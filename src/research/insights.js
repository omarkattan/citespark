// Findings are descriptive review candidates. Every row retains its observation IDs.
export function signals(rows,pairs){
 const out=[];
 for(const p of pairs){
  const axisName={lang:'English and Arabic',rep:'Repeated answers',period:'Collection periods',engine:'Engines'}[p.axis];
  if(!p.recommendationSetAgreement)out.push({type:axisName+' returned different recommendation sets',ids:p.ids,n:2,brand:'',stratum:[p.intent,p.market]});
  if(p.sourceOverlap!==null&&p.sourceOverlap<1&&p.axis==='period')out.push({type:'Cited domains differed across periods',ids:p.ids,n:2,brand:'',stratum:[p.intent,p.market]});
 }
 for(const r of rows.filter(r=>r.review))for(const c of r.review.claims){
  if(['outdated','contradicted'].includes(c.verdict))out.push({type:'Reviewed factual claim: '+c.verdict,ids:[r.id],n:1,brand:'',stratum:[r.intent,r.market]});
 }
 return out;
}
