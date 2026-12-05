import {askEngine,MOCK} from '../lib/dataforseo.js';
import {roster} from './roster.js';
import {digest,schedule,panel} from './instrument.js';

// Price ceilings must be independently verified for the pinned model, web search,
// maximum prompt and output. Never substitute a historical estimate for this record.
export const tariffs=Object.freeze({});
export const CAP=10_000_000;
export async function collectPeriod(pool,period,{rates=tariffs,ask=askEngine,now=new Date(),simulate=false}={}){
 if(![1,2].includes(period)||(!simulate&&MOCK))throw Error('Invalid period or simulated provider');
 const jobs=schedule().filter(j=>j.period===period);
 if(jobs.some(j=>!rates[j.engine]?.model||!Number.isSafeInteger(rates[j.engine].ceiling)||rates[j.engine].ceiling<=0))throw Error('Verified model-specific request ceilings required');
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(735104223)');
  const previous=(await client.query('SELECT * FROM gcc_research.observations WHERE digest=$1',[digest])).rows;
  if(period===2 && (!previous.some(r=>r.period===1)||previous.some(r=>r.period===1 && (!r.collected_at || new Date(r.collected_at).toISOString().slice(0,10)>=now.toISOString().slice(0,10)))))throw Error('Finish first period on an earlier UTC date');
  const reviews=(await client.query('SELECT DISTINCT ON(intent,language) * FROM gcc_research.panel_reviews WHERE digest=$1 ORDER BY intent,language,id DESC',[digest])).rows;
  for(const j of jobs){
   const pair=reviews.filter(r=>r.intent===j.intent&&r.approved);
   if(pair.length!==2||pair[0].reviewer===pair[1].reviewer)throw Error('Independent bilingual approvals required');
  }
  const key=j=>JSON.stringify([j.intent,j.lang,j.market,j.engine,j.period,j.rep]);
  const existing=new Set(previous.map(key)),pending=jobs.filter(j=>!existing.has(key(j)));
  const total=(await client.query('SELECT coalesce(sum(coalesce(actual,ceiling)),0) AS used FROM gcc_research.observations')).rows[0];
  if(Number(total.used)+pending.reduce((s,j)=>s+rates[j.engine].ceiling,0)>CAP)throw Error('Research budget exhausted');
  for(const j of pending){
   const instrument=panel.find(p=>p.id===j.intent);
   await client.query('INSERT INTO gcc_research.observations(digest,intent,market,lang,engine,period,rep,prompt,model,config,ceiling) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[digest,j.intent,j.market,j.lang,j.engine,j.period,j.rep,j.prompt,rates[j.engine].model,{method:'llm-api',geo:j.engine==='gemini'?'prompt-only':'search-country-hint',temperature:0.3,maxTokens:700,webSearch:true,tariff:rates[j.engine],instrument,roster:roster(instrument.industry,j.market),evaluator:'human-v1'},rates[j.engine].ceiling]);
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 for(const row of (await pool.query("SELECT * FROM gcc_research.observations WHERE digest=$1 AND period=$2 AND status='reserved' ORDER BY rep,intent,lang,engine",[digest,period])).rows){
  let sent=false;
  const onAttempt=async e=>{
   if(e.phase==='dispatch'){
    if(sent||e.request.body?.[0]?.model_name!==row.model)throw Error('Retry or model substitution blocked');
    const changed=await pool.query("UPDATE gcc_research.observations SET status='dispatched',request=$2,collected_at=now() WHERE id=$1 AND status='reserved' AND ceiling=$3 RETURNING id",[row.id,e.request,rates[row.engine].ceiling]);
    if(!changed.rowCount)throw Error('No unused reservation');
    sent=true;
   }else if(sent && e.response)await pool.query('UPDATE gcc_research.observations SET receipt=$2 WHERE id=$1',[row.id,e.response]);
  };
  const result=await ask({engine:row.engine,prompt:row.prompt,market:row.market,model:row.model,maxTokens:700,onAttempt});
  if(!sent)continue;
  const charge=result.ok&&result.evidence?.attemptCount===1&&result.costUsd>0?Math.ceil(result.costUsd*1e6):null;
  await pool.query('UPDATE gcc_research.observations SET status=$2,answer=$3,error=$4,evidence=$5,actual=$6 WHERE id=$1',[row.id,result.ok?'answered':'failed',result.text,result.error,result.evidence,charge]);
  if(charge!==null&&charge>row.ceiling)throw Error('Provider breached verified tariff; suspend collection');
 }
}
