import {readFileSync} from 'node:fs';
import {digest,panel,engines,markets,duplicateCandidates,schedule} from './instrument.js';
import {proposeClass,suggested,sources,summarize,validateReview} from './evaluate.js';
import {preview} from './preview.js';
import {fileURLToPath} from 'node:url';
import {signals,researchQuestions} from './insights.js';
import {comparisons,sourceFrequency} from './comparisons.js';
import {draft,pages} from './reports.js';

const base='/admin/research/gcc';
const html=readFileSync(new URL('./dashboard.html',import.meta.url),'utf8');
const method=readFileSync(new URL('../../docs/research/methodology.md',import.meta.url),'utf8');
const map=new Map(panel.map(p=>[p.id,p]));
const headers=(req,res,next)=>{res.set({'X-Robots-Tag':'noindex, nofollow','Cache-Control':'private, no-store'});next();};
const safePost=(req,res,next)=>req.is('application/json')&&req.headers['x-research-review']==='1'?next():res.sendStatus(415);
export function mountResearch(app,{many,one,requireAdmin,wrap}){
 app.use(base,headers,requireAdmin);
 const records=async(q={})=>{
  const params=[],where=[];
  for(const field of ['market','lang','engine','intent'])if(q[field]){params.push(q[field]);where.push('o.'+field+'=$'+params.length);}
  for(const [field,op] of [['from','>='],['to','<']])if(q[field]){
   if(!/^\d{4}-\d{2}-\d{2}$/.test(q[field])||!Number.isFinite(Date.parse(q[field])))throw Object.assign(Error('Invalid date'),{status:400});
   params.push(q[field]);where.push('o.created_at '+op+' ($'+params.length+"::date"+(field==='to'?" + interval '1 day'":'')+')');
  }
  const rows=await many('SELECT o.id,o.digest,o.intent,o.market,o.lang,o.engine,o.model,o.period,o.rep,o.status,o.config->\'instrument\' AS instrument,o.config->\'roster\' AS roster,o.evidence,o.created_at,o.collected_at,o.actual,o.ceiling,r.data AS review FROM gcc_research.observations o LEFT JOIN LATERAL (SELECT data FROM gcc_research.evaluations WHERE observation=o.id ORDER BY id DESC LIMIT 1) r ON true '+(where.length?'WHERE '+where.join(' AND '):'')+' ORDER BY o.id',params);
  return rows.map(r=>({...r,industry:r.instrument?.industry,branded:r.instrument?.branded,stage:r.instrument?.stage})).filter(r=>!q.industry||q.industry===r.industry);
 };
 app.get(base,(_req,res)=>res.type('html').send(html));
 app.get(base+'/share.png',(_req,res)=>res.sendFile(fileURLToPath(new URL('./share.png',import.meta.url))));
 app.get(base+'/state',wrap(async(req,res)=>{
  const rows=await records(req.query);
  const reviews=await many('SELECT DISTINCT ON(intent,language) intent,language,approved,reviewer FROM gcc_research.panel_reviews WHERE digest=$1 ORDER BY intent,language,id DESC',[digest]);
  const reports=await many('SELECT d.id,d.kind,d.created_at,(SELECT decision FROM gcc_research.report_reviews WHERE report=d.id ORDER BY id DESC LIMIT 1) AS decision FROM gcc_research.reports d ORDER BY d.id DESC');
  const stats=summarize(rows),cross=comparisons(rows);
  stats.insights.push(...signals(rows,cross.pairs),...researchQuestions(stats,rows,cross.pairs));
  res.json({digest,panel,engines,markets,reviews,reports,pages,method,duplicates:duplicateCandidates(panel),plan:schedule().length,stats:{...stats,...cross,sourceFrequency:sourceFrequency(rows)},ledger:rows.map(({evidence,review,...r})=>({...r,reviewed:!!review}))});
 }));
 app.post(base+'/question',safePost,wrap(async(req,res)=>{
  const {intent,language,approved,version}=req.body;
  if(version!==digest||!map.has(intent)||!['en','ar'].includes(language)||typeof approved!=='boolean')return res.sendStatus(400);
  const reviewer=req.session.userId;
  const opposite=await one('SELECT approved,reviewer FROM gcc_research.panel_reviews WHERE digest=$1 AND intent=$2 AND language<>$3 ORDER BY id DESC LIMIT 1',[digest,intent,language]);
  if(approved&&opposite?.approved&&opposite.reviewer===reviewer)return res.status(409).send('A different reviewer must approve the second language.');
  await one('INSERT INTO gcc_research.panel_reviews(digest,intent,language,approved,reviewer) VALUES($1,$2,$3,$4,$5) RETURNING id',[digest,intent,language,approved,reviewer]);res.sendStatus(204);
 }));
 app.get(base+'/answer/:id',wrap(async(req,res)=>{
  const row=await one('SELECT * FROM gcc_research.observations WHERE id=$1',[req.params.id]);if(!row)return res.sendStatus(404);
  const brands=row.config.roster;
  res.json({row,sources:sources(row.evidence),suggestions:brands.map(b=>({...b,matches:suggested(row.answer||'',b.aliases),proposal:proposeClass(row.answer,b)})),history:await many('SELECT data,recorded_at FROM gcc_research.evaluations WHERE observation=$1 ORDER BY id DESC',[row.id])});
 }));
 app.post(base+'/answer/:id',safePost,wrap(async(req,res)=>{
  const row=await one('SELECT * FROM gcc_research.observations WHERE id=$1 AND status=\'answered\'',[req.params.id]);if(!row)return res.sendStatus(404);
  const data=validateReview(row,req.body,row.config.roster);
  await one('INSERT INTO gcc_research.evaluations(observation,data,reviewer) VALUES($1,$2,$3) RETURNING id',[row.id,data,req.session.userId]);res.sendStatus(204);
 }));
 app.get(base+'/export',wrap(async(req,res)=>{
  const rows=await records(req.query);
  // Fixed output allowlist. Raw provider envelopes, accounts, quotations and freeform human text stay private.
  res.attachment('gcc-index-v1.json').json({version:digest,instrument:panel,coverage:rows.map(r=>({id:r.id,intent:r.intent,period:r.period,rep:r.rep,market:r.market,engine:r.engine,lang:r.lang,status:r.status,reviewed:!!r.review})),rows:rows.filter(r=>r.review).map(r=>({id:r.id,version:r.digest,intent:r.intent,market:r.market,lang:r.lang,engine:r.engine,model:r.model,period:r.period,rep:r.rep,collected:r.collected_at,brands:r.review.brands.map(({key,label,rank})=>({key,label,rank})),method:'llm-api',geographicMethod:r.engine==='gemini'?'prompt-only':'search-country-hint',stage:r.stage,industry:r.industry,branded:r.branded,roster:r.roster,citationAvailability:r.evidence?.citationCollection??'unavailable',sources:sources(r.evidence).map(s=>({domain:s.domain,url:s.url.split('?')[0],unresolved:s.unresolved,start:s.start,end:s.end,category:r.review.sources.find(c=>c.original===s.original)?.category??'unclassified'})),claims:r.review.claims.map(c=>c.verdict)}))});
 }));
 app.post(base+'/reports',safePost,wrap(async(req,res)=>{
  const rows=await records(req.query),stats={...summarize(rows),...comparisons(rows)},doc=draft(req.body.kind,stats,req.query);
  res.json(await one('INSERT INTO gcc_research.reports(kind,document,reviewer) VALUES($1,$2,$3) RETURNING id',[req.body.kind,doc,req.session.userId]));
 }));
 app.post(base+'/reports/:id/review',safePost,wrap(async(req,res)=>{
  const {decision,note}=req.body;
  if(!['approved','revise'].includes(decision)||typeof note!=='string'||!note.trim())return res.sendStatus(400);
  const added=await one('INSERT INTO gcc_research.report_reviews(report,reviewer,decision,note) SELECT id,$2,$3,$4 FROM gcc_research.reports WHERE id=$1 AND reviewer<>$2 RETURNING id',[req.params.id,req.session.userId,decision,note.trim().slice(0,2000)]);
  if(!added)return res.status(409).send('An independent administrator must review the draft.');res.sendStatus(204);
 }));
 app.get(base+'/reports/:id',wrap(async(req,res)=>{const r=await one('SELECT document FROM gcc_research.reports WHERE id=$1',[req.params.id]);if(!r)return res.sendStatus(404);res.json(r.document);}));
 app.get(base+'/preview/:slug',wrap(async(req,res)=>{
  const slug=req.params.slug;if(!pages.includes(slug))return res.sendStatus(404);
  const market={uae:'AE','saudi-arabia':'SA',jordan:'JO'}[slug],rows=await records(market?{market}:{});
  res.type('html').send(preview(slug,rows,summarize(rows),method));
 }));
 app.use(base,(err,req,res,next)=>err.status===400?res.status(400).json({error:err.message}):next(err));
 app.get(['/research/',...pages.map(p=>'/research/'+p+'/')],(req,res)=>res.set('X-Robots-Tag','noindex, nofollow').sendStatus(404));
}
