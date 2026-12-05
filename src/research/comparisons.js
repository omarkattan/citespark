import {groups,sources} from './evaluate.js';
import {roster} from './roster.js';
const overlap=(a,b)=>{const union=new Set([...a,...b]);return union.size?[...a].filter(v=>b.has(v)).length/union.size:null;};
export function comparisons(rows){
 const valid=rows.filter(r=>r.review&&r.status==='answered');
 const pairs=[];
 for(const axis of ['lang','engine','period','rep']){
  const fields=['intent','market','digest','lang','engine','period','rep'].filter(f=>f!==axis);
  if(axis!=='engine')fields.push('model');
  for(const g of groups(valid,r=>JSON.stringify(fields.map(f=>r[f]))).values()){
   for(let i=0;i<g.length;i++)for(const b of g.slice(i+1)){
    const a=g[i];if(a[axis]===b[axis])continue;
    const available=r=>Array.isArray(r.evidence?.annotations)&&r.evidence?.citationCollection==='recorded';
    const names=r=>new Set(r.review.brands.filter(x=>x.label==='recommended').map(x=>x.key));
    const hosts=r=>new Set(sources(r.evidence).filter(s=>!s.unresolved).map(s=>s.domain));
    const left=names(a),right=names(b);
    pairs.push({axis,from:a[axis],to:b[axis],ids:[a.id,b.id],intent:a.intent,market:a.market,recommendationSetAgreement:left.size===right.size&&[...left].every(k=>right.has(k)),sourceOverlap:available(a)&&available(b)?overlap(hosts(a),hosts(b)):null,geographyComparable:(a.engine==='gemini')===(b.engine==='gemini')});
   }
  }
 }
 const ownership=[];
 for(const row of valid){
  const links=sources(row.evidence),known=row.evidence?.citationCollection==='recorded'&&links.length>0&&links.every(l=>!l.unresolved);
  for(const brand of row.roster||roster(row.industry,row.market)){
   const official=l=>l.domain===brand.domain||l.domain?.endsWith('.'+brand.domain);
   ownership.push({id:row.id,brand:brand.key,official:known?links.some(official):null,thirdParty:known?links.some(l=>!official(l)):null,domain:brand.domain});
  }
 }
 return {pairs,ownership};
}

export function sourceFrequency(rows){
 const valid=rows.filter(r=>r.review&&r.status==='answered'),seen=new Map();
 for(const r of valid){
  for(const domain of new Set(sources(r.evidence).filter(s=>!s.unresolved).map(s=>s.domain))){
   const key=JSON.stringify([r.market,r.industry,r.engine,r.lang,domain]);
   if(!seen.has(key))seen.set(key,{domain,market:r.market,industry:r.industry,engine:r.engine,lang:r.lang,ids:[],intents:new Set(),periods:new Set()});
   const cell=seen.get(key);cell.ids.push(r.id);cell.intents.add(r.intent);cell.periods.add(r.period);
  }
 }
 return [...seen.values()].map(s=>({...s,intents:s.intents.size,periods:s.periods.size,n:s.ids.length}));
}
