import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {askEngine,llmRequest} from '../src/lib/dataforseo.js';
import {reuseExpansion} from '../src/lib/measurement-expansion.js';
import {fetchPage} from '../src/lib/discover.js';
const {PGlite}=await import(process.env.PGLITE_MODULE||'@electric-sql/pglite');

test('expanding the panel preserves individual captures and never mixes settings, ages or projects',async()=>{
  const db=new PGlite();
  try {
    await db.exec(readFileSync(new URL('../src/db/schema.sql',import.meta.url),'utf8'));
    await db.exec(`INSERT INTO orgs(id,name) VALUES(1,'Example');
      INSERT INTO projects(id,org_id,name,brand_name,domain,market,engines,runs_per_cycle)
      VALUES(28,1,'Test','Test','example.org','AE','{chatgpt,perplexity}',3);
      INSERT INTO prompts(id,project_id,text) VALUES(1,28,'Which company?');`);
    const prompt={id:1,text:'Which company?'},date='2026-12-08';
    const prior={engines:['chatgpt','perplexity'],models:{chatgpt:'pin',perplexity:'sonar'},runs:3,locationName:null,market:'AE',maxTokens:2000};
    const expanded={...prior,engines:[...prior.engines,'claude'],models:{...prior.models,claude:'new'}};
    await db.query(`INSERT INTO measurement_batches(id,project_id,cycle_date,status,settings,completed_at)
      VALUES(101,28,$1,'completed',$2,now())`,[date,JSON.stringify(prior)]);
    const jobs=()=>expanded.engines.flatMap(engine=>[0,1,2].map(runIndex=>({engine,runIndex,prompt})));
    for(const [idx,{engine,runIndex}] of jobs().slice(0,6).entries()){
      const id=idx+1,text='Recorded answer '+id,receipt='request-'+id;
      await db.query(`INSERT INTO runs(id,measurement_id,project_id,prompt_id,engine,run_index,response_text,citation_evidence)
        VALUES($1,101,28,1,$2,$3,$4,$5)`,[id,engine,runIndex,text,JSON.stringify({providerRequestId:receipt})]);
      await db.query(`INSERT INTO measurement_checks(measurement_id,prompt_id,engine,run_index,question_text,state,selected_run_id)
        VALUES(101,1,$1,$2,$3,'collected',$4)`,[engine,runIndex,prompt.text,id]);
      const request=llmRequest(engine,prompt.text,'AE',prior.models[engine],2000);
      const response={tasks:[{id:receipt,status_code:20000,result:[{model_name:prior.models[engine],items:[{type:'message',sections:[{text}]}]}]}]};
      await db.query(`INSERT INTO provider_attempts(id,measurement_id,prompt_id,engine,run_index,request,response,provider_request_id,http_status,completed_at)
        VALUES($1,101,1,$2,$3,$4,$5,$6,200,now())`,['event-'+id,engine,runIndex,JSON.stringify(request),JSON.stringify(response),receipt]);
    }
    const batch=jobs();
    const result=await reuseExpansion(db,28,date,expanded,batch);
    assert.equal(result.reused,6);
    assert.deepEqual(batch.slice(0,6).map(j=>j.savedAnswer.text),[1,2,3,4,5,6].map(i=>'Recorded answer '+i));
    assert.ok(batch.slice(0,6).every(j=>j.savedAnswer.costUsd===0 && j.savedAnswer.collectedAt && j.savedAnswer.evidence.replayed));
    assert.ok(batch.slice(6).every(j=>!j.savedAnswer));
    for(const setting of [prior,{...expanded,runs:1},{...expanded,market:'JO'},{...expanded,maxTokens:3000}])
      assert.equal(await reuseExpansion(db,28,date,setting,jobs()),null);
    assert.equal(await reuseExpansion(db,29,date,expanded,jobs()),null);
    assert.equal(await reuseExpansion(db,28,'2026-12-09',expanded,jobs()),null);
    const changed={...expanded,models:{...expanded.models,chatgpt:'different'}};
    assert.equal((await reuseExpansion(db,28,date,changed,jobs())).reused,3);
    await db.exec("UPDATE measurement_checks SET state='failed' WHERE run_index=0; UPDATE provider_attempts SET completed_at=now()-interval '65 minutes' WHERE run_index=1");
    assert.equal((await reuseExpansion(db,28,date,expanded,jobs())).reused,2);
    await db.exec("UPDATE measurement_batches SET started_at=now()-interval '65 minutes'");
    assert.equal(await reuseExpansion(db,28,date,expanded,jobs()),null);
  }finally{await db.close();}
});

test('charged failures, uncertain transport and duplicate refusals never trigger a second POST',async t=>{
  process.env.DATAFORSEO_LOGIN='fixture';process.env.DATAFORSEO_PASSWORD='fixture';
  for(const engine of ['chatgpt','ai_overview']){
    for(const status of [50000,40205,'timeout']){
      let calls=0;
      const mock=t.mock.method(globalThis,'fetch',async()=>{
        calls++;
        if(status==='timeout')throw Error('fetch failed');
        return Response.json({tasks:[{id:'one',cost:status===50000?.01:0,status_code:status,status_message:status===50000?'Internal Error.':'Duplicate task limit exceeded'}]});
      });
      const a=await askEngine({engine,prompt:'Example?',market:'AE',model:'pin'});
      mock.mock.restore();
      assert.equal(a.ok,false);assert.equal(calls,1);assert.equal(a.costUsd,status===50000?.01:0);
    }
  }
});

test('paid site fallback serves concurrent and subsequent lookups once',async t=>{
  process.env.DATAFORSEO_LOGIN='fixture';process.env.DATAFORSEO_PASSWORD='fixture';
  let calls=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(!url.includes('instant_pages'))return new Response(null,{status:403});
    calls++;
    return Response.json({tasks:[{status_code:20000,result:[{items:[{status_code:200,meta:{title:'Example'}}]}]}]});
  });
  const url='https://example.org/test';
  const results=await Promise.all([fetchPage(url),fetchPage(url)]);
  assert.equal(results[0].via,'dataforseo');
  assert.equal((await fetchPage(url)).structured.title,'Example');
  assert.equal(calls,1);
});
test('simultaneous valid public demos share one set of three independent checks',async()=>{
  let calls=0;const writes=[];
  const code=readFileSync(new URL('../src/lib/demo.js',import.meta.url),'utf8').replace(/^import .*;\n/gm,'').replaceAll('export ','');
  const api=new Function('crypto','one','query','askEngine','analyseRun','resolveModel','ENGINES','MOCK',
    code+';return {runDemo,signQuestion};')(await import('node:crypto'),async()=>null,async(sql,p)=>writes.push(p),
      async()=>{calls++;return {ok:true,text:'Example is recommended for the intended service.',citations:[],costUsd:.02};},
      async()=>[{mentioned:true}],async()=>'pin',{chatgpt:{}},false);
  const domain='example.org',question='Who can help?',token=api.signQuestion(domain,question);
  const run=ipHash=>api.runDemo({domain,question,token,ipHash,brandName:'Example',market:'AE'});
  const results=await Promise.all([run('one'),run('two')]);
  assert.equal(calls,3);assert.equal(writes.length,2);
  assert.equal(results.filter(r=>r.cached).length,1);
  assert.ok(results.every(r=>r.ok&&r.runs===3));
});
