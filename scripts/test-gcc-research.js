import test from 'node:test';
import assert from 'node:assert/strict';
import {panel,pilot,fullPilot,question,schedule,duplicateCandidates} from '../src/research/instrument.js';
import {proposeClass,normalize,sources,suggested,interval,validateReview,summarize} from '../src/research/evaluate.js';
import {collectPeriod} from '../src/research/collect.js';
import {comparisons} from '../src/research/comparisons.js';
import {draft,pages} from '../src/research/reports.js';
import {preview} from '../src/research/preview.js';
const bank={key:'ADCB',aliases:['ADCB','بنك أبوظبي التجاري']};
const row={id:1,digest:'v1',status:'answered',period:1,rep:1,intent:'banking-01',industry:'banking',lang:'en',market:'AE',engine:'chatgpt',model:'pin',stage:'discovery',branded:false,answer:'We recommend ADCB.',evidence:{annotations:[{url:'https://adcb.com/a?utm_source=x',start_index:2,end_index:7}],searchResults:[{url:'https://candidate.example'}],citationCollection:'recorded'}};
const review={brands:[{key:'ADCB',label:'recommended',rank:1,quote:'recommend ADCB'}],claims:[],sources:[]};
test('instrument, stages, matched render and unique cells',()=>{
 assert.equal(panel.length,120);assert.equal(new Set(panel.map(p=>p.id)).size,120);
 for(const l of ['en','ar'])assert.equal(new Set(panel.map(p=>p[l])).size,120);
 for(const industry of new Set(panel.map(p=>p.industry))){const g=panel.filter(p=>p.industry===industry);assert.equal(g.length,20);assert.equal(g.filter(p=>p.branded).length,2);}
 assert.equal(pilot.length,6);assert.equal(fullPilot.length,30);
 for(const p of panel)for(const m of ['AE','SA','JO'])for(const l of ['en','ar']){const q=question(p,m,l);assert.ok(q.length<500&&!q.includes('{'));assert.ok(l==='ar'?q.endsWith('؟'):q.endsWith('?'));}
 assert.equal(new Set(schedule().map(j=>JSON.stringify(j))).size,216);
});
test('review suggestions and ambiguous mentions',()=>{
 assert.deepEqual(suggested('abcADCB and بنك أبوظبي التجاري',bank.aliases),[bank.aliases[1]]);
 assert.ok(duplicateCandidates([{id:'a',en:'Which bank allows wire transfers?',ar:'أين أحول أموالي؟'},{id:'b',en:'What bank allows wire transfers?',ar:'أين أحول أموالي؟'}]).length);
 for(const [text,label] of [['We recommend ADCB.','recommended'],['Avoid ADCB.','negative'],['Compared with ADCB, B is cheaper.','comparison'],['ADCB opened a branch.','mention'],['لا أنصح ببنك آخر.','absent']])assert.equal(proposeClass(text,bank).label,label);
 const valid=validateReview(row,review,[bank]);assert.equal(valid.brands[0].rank,1);
 for(const label of ['mention','comparison','negative'])assert.throws(()=>validateReview(row,{...review,brands:[{...review.brands[0],label}]},[bank]));
 assert.throws(()=>validateReview(row,{...review,claims:[{quote:'ADCB',verdict:'supported'}]},[bank]));
});
test('source provenance preserves raw spans and excludes retrieval candidates',()=>{
 const s=sources(row.evidence);assert.equal(s.length,1);assert.equal(s[0].url,'https://adcb.com/a');assert.equal(s[0].start,2);assert.ok(s[0].original.includes('utm_'));assert.equal(normalize('javascript:alert(1)'),null);
});
test('paired evidence, confidence suppression and report gating',()=>{
 const a={...row,review},b={...a,id:2,lang:'ar',review:{...review,brands:[{key:'ADCB',label:'mention',quote:'ADCB'}]}};
 const stats=summarize([a,b,{...row,status:'failed'}]);assert.equal(stats.reviewed,2);assert.equal(stats.metrics[0].topFive.mean,1);assert.equal(stats.metrics[1].topFive.mean,0);
 assert.equal(interval([a,b],()=>1).ci,null);const pairs=comparisons([a,b]).pairs;assert.equal(pairs.length,1);assert.equal(pairs[0].recommendationSetAgreement,false);
 assert.throws(()=>draft('monthly',summarize([]),{}));for(const k of ['monthly','quarterly','annual'])assert.equal(draft(k,stats,{}).status,'draft');
 for(const slug of pages){const html=preview(slug,[],summarize([]),'method');assert.ok(html.includes('noindex,nofollow'));assert.ok(html.includes('https://cited.ae/research/'+slug+'/'));assert.equal(html.includes('application/ld+json'),slug==='methodology');}
});
test('production collector blocks before any call without verified tariffs',async()=>{await assert.rejects(collectPeriod({},1),/ceilings/);});
