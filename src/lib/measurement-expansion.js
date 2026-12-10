import {llmRequest,answerFromPayload} from './dataforseo.js';
import {introductionOnly} from './answer-eligibility.js';

// Only extend the last completed monitoring panel. A normal repeat of the
// same panel, an independent study, or a different day must stay fresh.
export async function reuseExpansion(db,projectId,cycle,settings,jobs) {
  if(settings.engines.length<2)return null;
  const {rows:[prior]}=await db.query(`SELECT id,settings,status,legacy,recovery_of,
    started_at >= now()-interval '1 hour' AS recent
    FROM measurement_batches WHERE project_id=$1 AND cycle_date=$2 AND purpose='monitoring'
    ORDER BY started_at DESC,id DESC LIMIT 1`,[projectId,cycle]);
  const old=prior?.settings;
  if(!prior?.recent||prior.legacy||prior.status!=='completed'||prior.recovery_of||
     !old?.engines?.length||old.runs!==settings.runs||old.market!==settings.market||
     old.locationName!==settings.locationName||old.maxTokens!==settings.maxTokens||
     old.engines.length>=settings.engines.length||!old.engines.every(e=>settings.engines.includes(e)))return null;
  const candidates=[];
  for(const [idx,{prompt,engine,runIndex}] of jobs.entries()){
    if(!old.engines.includes(engine)||!settings.models[engine])continue;
    const request=llmRequest(engine,prompt.text,settings.market,settings.models[engine],settings.maxTokens);
    if(request)candidates.push({idx,prompt_id:prompt.id,engine,run_index:runIndex,question:prompt.text,request});
  }
  // Join the selected run to its original successful receipt. Never copy a
  // previous brand score, substitute another replicate or pay for a replay.
  let reused=0;
  for(let offset=0;offset<candidates.length;offset+=30){
    const {rows}=await db.query(`SELECT x.idx,a.id,a.completed_at,a.response,a.provider_request_id,r.response_text
      FROM jsonb_to_recordset($3::jsonb) AS x(idx int,prompt_id int,engine text,run_index int,question text,request jsonb)
      JOIN measurement_checks c ON c.measurement_id=$1 AND c.prompt_id=x.prompt_id AND c.engine=x.engine
        AND c.run_index=x.run_index AND c.question_text=x.question AND c.state='collected'
      JOIN runs r ON r.id=c.selected_run_id AND r.project_id=$2 AND r.ok AND r.quality_review IS NULL
      JOIN provider_attempts a ON a.measurement_id=c.measurement_id AND a.prompt_id=c.prompt_id
        AND a.engine=c.engine AND a.run_index=c.run_index AND a.request=x.request
        AND a.provider_request_id=r.citation_evidence->>'providerRequestId'
      WHERE a.http_status=200 AND a.error IS NULL AND a.completed_at>=now()-interval '1 hour'`,
      [prior.id,projectId,JSON.stringify(candidates.slice(offset,offset+30))]);
    for(const row of rows){
      const job=jobs[row.idx];
      if(job.savedAnswer||!row.provider_request_id||row.response?.tasks?.[0]?.id!==row.provider_request_id)continue;
      const answer=answerFromPayload(job.engine,row.response);
      if(!answer?.ok||answer.text!==row.response_text||introductionOnly(answer.text))continue;
      job.savedAnswer={...answer,collectedAt:row.completed_at,
        evidence:{...answer.evidence,sourceMeasurementId:prior.id,sourceAttemptId:row.id}};
      reused++;
    }
  }
  return reused?{sourceId:prior.id,reused}:null;
}
