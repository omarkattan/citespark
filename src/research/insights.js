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

export function researchQuestions(stats,rows,pairs){
 const out=[],tracked=rows.filter(r=>r.review&&r.status==='answered');
 const append=(type,brand,ids,stratum)=>out.push({type,brand,ids:[...new Set(ids)],n:new Set(ids).size,stratum});
 for(const p of pairs.filter(p=>p.axis==='rep')){
  const a=tracked.find(r=>r.id===p.ids[0]),b=tracked.find(r=>r.id===p.ids[1]);
  for(const brand of a.review.brands.filter(x=>x.rank!=null)){
   const other=b.review.brands.find(x=>x.key===brand.key);
   if(other?.rank!=null&&Math.abs(brand.rank-other.rank)>=2)append('Recommendation moved at least two positions across repeats',brand.key,p.ids,[p.intent,p.market]);
  }
 }
 const buckets=new Map();
 for(const m of stats.metrics){
  const [market,industry,lang,engine,,branded,model,version]=m.stratum,key=JSON.stringify([m.brand,market,industry,lang,engine,model,version]);
  if(!buckets.has(key))buckets.set(key,{yes:[],no:[]});
  buckets.get(key)[branded?'yes':'no'].push(m);
 }
 for(const [key,{yes,no}] of buckets){
  if(!yes.length||!no.length)continue;
  const rate=arr=>arr.reduce((s,m)=>s+m.voice.numerator,0)/arr.reduce((s,m)=>s+m.mentions.n,0);
  if(rate(yes)!==rate(no))append('Branded and unbranded samples had different observed mention rates; buyer-stage mix may contribute',JSON.parse(key)[0],[...yes,...no].flatMap(m=>m.ids),JSON.parse(key).slice(1));
 }
 const changes=new Map();
 for(const p of pairs.filter(p=>p.axis==='period'&&!p.recommendationSetAgreement)){
  const a=tracked.find(r=>r.id===p.ids[0]),key=JSON.stringify([a.market,a.industry,a.lang,a.engine,a.model]);
  if(!changes.has(key))changes.set(key,[]);
  changes.get(key).push(p);
 }
 for(const [key,g] of changes)if(new Set(g.map(p=>p.intent)).size>=3)append('Several intents changed on the same platform. Test a platform-change hypothesis against matched controls.','',g.flatMap(p=>p.ids),JSON.parse(key));
 return out;
}
