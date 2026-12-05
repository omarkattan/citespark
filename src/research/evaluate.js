import {citationHost,opaqueCitation} from '../lib/citation-evidence.js';
export const labels=['absent','mention','comparison','negative','recommended'];
export const verdicts=['supported','partially supported','contradicted','outdated','missing evidence','unverifiable'];
export const categories=['official','government','publisher','directory','academic','other','unclassified'];
export function normalize(raw){
 try{const u=new URL(raw);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return null;
 u.hash='';for(const k of [...u.searchParams.keys()])if(/^utm_|^(gclid|fbclid|msclkid)$/i.test(k))u.searchParams.delete(k);return u.href;}catch{return null;}
}
export function sources(evidence){
 return (evidence?.annotations||[]).flatMap(a=>{
  const c=a.url_citation||a,original=c.url,url=normalize(original);
  return url?[{original,url,domain:citationHost(url),unresolved:opaqueCitation(url),start:c.start_index??null,end:c.end_index??null}]:[];
 });
}
const norm=s=>s.normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/gu,'').replace(/[أإآ]/gu,'ا');
export function suggested(text,aliases){
 const normalized=' '+norm(text).replace(/[^\p{L}\p{N}]+/gu,' ')+' ';
 return aliases.filter(alias=>alias.trim()&&normalized.includes(' '+norm(alias).replace(/[^\p{L}\p{N}]+/gu,' ').trim()+' '));
}
export function validateReview(row,data,brands){
 const fail=()=>{throw Object.assign(Error('Review needs a complete roster, exact answer quotations and valid source evidence.'),{status:400});};
 if(!row.answer||!data||!Array.isArray(data.brands)||!Array.isArray(data.claims)||!Array.isArray(data.sources))fail();
 const ranks=new Set(),ids=new Set(),cited=sources(row.evidence);
 for(const b of data.brands){
  if(!brands.some(x=>x.key===b.key)||ids.has(b.key)||!labels.includes(b.label))fail();
  ids.add(b.key);
  if(b.label!=='absent'&&(!b.quote||!row.answer.includes(b.quote)))fail();
  if(b.label==='recommended'){
   if(b.rank!==null&&(!Number.isInteger(b.rank)||b.rank<1||ranks.has(b.rank)))fail();
   if(b.rank!==null)ranks.add(b.rank);
  }else if(b.rank!=null)fail();
 }
 if(ids.size!==brands.length||!ids.size)fail();
 for(const c of data.claims){
  if(!c.quote||!row.answer.includes(c.quote)||!verdicts.includes(c.verdict))fail();
  if(!['missing evidence','unverifiable'].includes(c.verdict)&&(!normalize(c.source)||!c.excerpt?.trim()||!Number.isFinite(Date.parse(c.capturedAt))))fail();
 }
 for(const s of data.sources)if(!cited.some(c=>c.original===s.original)||!categories.includes(s.category))fail();
 return {version:'human-v1',brands:data.brands.map(({key,label,quote,rank})=>({key,label,quote,rank})),claims:data.claims.map(({quote,verdict,source,excerpt,capturedAt})=>({quote,verdict,source,excerpt,capturedAt})),sources:data.sources.map(({original,category})=>({original,category}))};
}
const avg=a=>a.length?a.reduce((s,n)=>s+n,0)/a.length:null;
export function groups(rows,key){const m=new Map();for(const r of rows){const k=key(r);if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;}
// Equal intent weighting within each fixed collection period, then equal periods.
// Bootstrap complete intent trajectories (both periods, languages and engines together).
export function interval(rows,value){
 const by=groups(rows,r=>r.intent);
 const trajectories=[...by.values()].map(rs=>avg([...groups(rs,r=>r.period).values()].map(g=>avg(g.map(value)))));
 const mean=avg(trajectories);
 const dates=new Set(rows.map(r=>r.period));
 const complete=[...by.values()].every(g=>dates.size===groups(g,r=>r.period).size&&[...groups(g,r=>r.period).values()].every(cell=>new Set(cell.map(r=>r.rep)).size===3));
 if(!complete||trajectories.length<10||dates.size<2)return {mean,ci:null,intents:by.size,n:rows.length};
 let seed=123456;
 const draws=Array.from({length:2000},()=>avg(trajectories.map(()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return trajectories[Math.floor(seed/4294967296*trajectories.length)];}))).sort((a,b)=>a-b);
 return {mean,ci:[draws[49],draws[1949]],intents:by.size,n:rows.length};
}
export function summarize(rows){
 const valid=rows.filter(r=>r.status==='answered'&&r.review);
 const metrics=[];
 for(const [stratum,slice] of groups(valid,r=>JSON.stringify([r.market,r.industry,r.lang,r.engine,r.stage,r.branded,r.model,r.digest]))){
  for(const key of new Set(slice.flatMap(r=>r.review.brands.map(b=>b.key)))){
   const obs=slice.map(r=>({...r,b:r.review.brands.find(b=>b.key===key)})).filter(r=>r.b);
   const named=r=>Number(r.b.label!=='absent'),rec=r=>Number(r.b.label==='recommended');
   const ranked=obs.filter(r=>!rec(r)||r.b.rank!==null);
   const total=obs.reduce((s,r)=>s+r.review.brands.filter(b=>b.label!=='absent').length,0);
   metrics.push({stratum:JSON.parse(stratum),brand:key,ids:obs.map(r=>r.id),mentions:interval(obs,named),recommendations:interval(obs,rec),first:interval(ranked,r=>Number(r.b.rank===1)),topFive:interval(ranked,r=>Number(rec(r)&&r.b.rank<=5)),mrr:interval(ranked,r=>rec(r)?1/r.b.rank:0),voice:{numerator:obs.filter(named).length,denominator:total},periods:[...groups(obs,r=>r.period)].map(([period,g])=>({period,n:g.length,mentions:g.filter(named).length})),repVariation:[...groups(obs,r=>r.intent+'|'+r.period)].filter(([,g])=>g.length>1).map(([cell,g])=>({cell,n:g.length,range:Math.max(...g.map(rec))-Math.min(...g.map(rec))}))});
  }
 }
 const citations=valid.flatMap(r=>sources(r.evidence).map(c=>({...c,id:r.id,category:r.review.sources.find(s=>s.original===c.original)?.category||'unclassified'})));
 const claims=valid.flatMap(r=>r.review.claims.map(c=>({...c,id:r.id})));
 const insights=metrics.filter(m=>m.mentions.mean>m.recommendations.mean||m.mentions.mean===0).map(m=>({type:m.mentions.mean===0?'No reviewed answer named this brand':'Mentions exceeded recommendations',brand:m.brand,stratum:m.stratum,n:m.ids.length,ids:m.ids}));
 return {attempted:rows.length,reviewed:valid.length,metrics,citations,claims,insights};
}

// A conservative proposal for human review, never a published classification.
// Keep the original sentence so that the operator can reject an alias collision.
export function proposeClass(text,brand){
 const sentences=String(text||'').split(/(?<=[.!?؟؛\n])\s+/u);
 for(const quote of sentences){
  if(!suggested(quote,brand.aliases).length)continue;
  const s=norm(quote);
  let label='mention';
  if(/\b(avoid|cannot recommend|do not recommend|wouldn't recommend)\b|لا (?:انصح|اوصي)|تجنب/u.test(s))label='negative';
  else if(/\b(versus|compared|whereas|unlike)\b|مقارنة|بخلاف/u.test(s))label='comparison';
  else if(/\b(we recommend|i recommend|i suggest|we suggest)\b|(?:انصح|نوصي|اوصي) ب/u.test(s))label='recommended';
  const position=quote.trim().match(/^(\d+)[.)]\s/u);
  return {key:brand.key,quote,label,rank:label==='recommended'&&position?Number(position[1]):null};
 }
 return {key:brand.key,quote:'',label:'absent',rank:null};
}
