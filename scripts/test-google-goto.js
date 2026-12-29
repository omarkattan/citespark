import test from 'node:test';
import assert from 'node:assert/strict';
import {askEngine,answerFromPayload,isSourceUrl,recoverGoogleReceipt} from '../src/lib/dataforseo.js';
import {citationFacts} from '../src/lib/citation-evidence.js';
import {isWrapper} from '../src/lib/citation-wrapper.js';
import {isGoogleGoto,nonGotoSql,withResolution} from '../src/lib/citation-policy.js';

const redirect='https://google.com/goto?url=opaque';
const direct='https://example.org/page';
const marked=direct+'?utm_source=google#section';
const payload=(links)=>({tasks:[{status_code:20000,id:'fixture-1',cost:0,result:[{items:[{
 type:'ai_overview',markdown:'A sufficiently long answer with a supporting reference. '+links.join(' '),
 references:links.map(url=>({url})),links:links.map(url=>({link:url}))
}]}]}]});
const facts=a=>citationFacts([{...a,id:1,engine:'ai_mode',ok:true,response_text:a.text,
 citation_evidence:a.evidence,citations:a.citations.map(c=>({...c,resolution_status:c.resolutionStatus}))}],'example.org').engines[0];

test('Google Goto is evidence, never a publisher. Match host and path boundaries',()=>{
 for(const url of [redirect,'https://www.google.com/goto/a','https://google.com/goto','https://GOOGLE.COM/GOTO?x=1']){
  assert.equal(isGoogleGoto(url),true);
  assert.equal(isSourceUrl(url),false);
 }
 for(const url of [direct,'https://google.com/finance','https://google.com/goto-next','https://publisher.org/goto','https://google.com.example.org/goto']){
  assert.equal(isGoogleGoto(url),false);
  assert.equal(isSourceUrl(url),true);
 }
 assert.equal(isWrapper(redirect),true);
 assert.equal(isSourceUrl('https://www.google.com/maps/place/x'),false);
 assert.ok(nonGotoSql.includes('/goto'));
});

test('opaque-only evidence with no legacy status cannot establish zero',()=>{
 const a=answerFromPayload('ai_mode',payload([redirect]));
 assert.equal(a.citations.length,1);
 assert.equal(a.citations[0].resolutionStatus,'unresolved');
 assert.equal(facts(a).attributable,0);
 assert.equal(facts(a).noCitationReturned,0);
 assert.equal(facts(a).citationRate,null);
 delete a.citations[0].resolutionStatus;
 assert.equal(facts(a).unresolved,1);
 assert.equal(facts(a).citationRate,null);
});

test('live and replay preserve the raw reply, mixed evidence and direct deduplication',async t=>{
 const calls=[],events=[];
 const raw=payload([redirect,marked,direct]),before=JSON.stringify(raw);
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  calls.push({url,init});
  return Response.json(raw);
 });
 for(const engine of ['ai_mode','ai_overview']){
  const a=await askEngine({engine,market:'AE',prompt:'ما هي الخيارات المتاحة؟',onAttempt:e=>events.push(e)});
  const b=answerFromPayload(engine,raw);
  assert.equal(a.ok,true);
  assert.equal(JSON.parse(calls.at(-1).init.body)[0].resolve_goto_urls,true);
  assert.deepEqual(events.at(-1).response,raw);
  assert.deepEqual(a.citations,b.citations);
  assert.deepEqual(b.citations.map(c=>c.url),[redirect,direct]);
  assert.equal(b.citations[1].resolutionStatus,undefined);
  assert.equal(facts(b).ownedAnswers,1);
  assert.equal(facts(b).citationRate,null);
  assert.equal(facts(answerFromPayload(engine,payload([marked,direct]))).citationRate,1);
 }
 assert.equal(calls.length,2);
 assert.equal(JSON.stringify(raw),before);
});

test('old and explicit pending receipt URLs resume the same task without another POST',async t=>{
 const base='https://api.dataforseo.com/v3/serp/google/ai_mode/task_get/advanced/fixture-1';
 const receipt={id:'fixture-1',cost:0.002};
 const pending=url=>recoverGoogleReceipt('ai_mode',[{request:{url,receipt},response:{tasks:[{id:receipt.id,status_code:40602}]}}]);
 assert.deepEqual(pending(base),receipt);
 assert.deepEqual(pending(base+'?resolve_goto_urls=true'),receipt);
 assert.equal(pending(base+'?resolve_goto_urls=false'),null);
 assert.equal(pending(base+'2'),null);
 const calls=[];
 t.mock.method(globalThis,'fetch',async(url,init)=>{calls.push([url,init.method]);return Response.json(payload([direct]));});
 const a=await askEngine({engine:'ai_mode',market:'AE',prompt:'Which?',googleReceipt:receipt});
 assert.equal(a.ok,true);
 assert.deepEqual(calls,[[base+'?resolve_goto_urls=true','GET']]);
 assert.equal(a.evidence.providerRequestId,receipt.id);
});

test('mixed answers keep direct links and the original redirect on failure or success',()=>{
 const c={url:direct,domain:'example.org'},w={url:redirect,domain:'google.com'};
 const host=url=>new URL(url).hostname;
 assert.equal(withResolution(c,undefined,isWrapper(c.url),host),c);
 const pending=withResolution(w,{resolved:false},isWrapper(w.url),host);
 assert.equal(pending.resolutionStatus,'unresolved');
 assert.equal(pending.originalUrl,redirect);
 const done=withResolution(w,{resolved:true,url:direct},isWrapper(w.url),host);
 assert.equal(done.resolutionStatus,'resolved');
 assert.equal(done.domain,c.domain);
 assert.equal(done.originalUrl,redirect);
 assert.equal(w.url,redirect);
});
