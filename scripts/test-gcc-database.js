// Run against a disposable PGlite engine. Install @electric-sql/pglite in a
// temporary directory; set GCC_TEST_PGLITE to its absolute dist/index.js.
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {mountResearch} from '../src/research/routes.js';
import {digest,engines,pilot} from '../src/research/instrument.js';
import {collectPeriod} from '../src/research/collect.js';
test('two-period PostgreSQL pipeline, review, export and access boundaries',{skip:!process.env.GCC_TEST_PGLITE},async()=>{
 const {PGlite}=await import(process.env.GCC_TEST_PGLITE),db=new PGlite();
 const sql=readFileSync(new URL('../src/research/schema.sql',import.meta.url),'utf8');
 await db.exec(sql);await db.exec(sql);
 const query=async(s,p)=>{const r=await db.query(s,p);return {...r,rowCount:r.rows.length||r.affectedRows};};
 const pool={query,connect:async()=>({query,release(){}})};
 const rates=Object.fromEntries(engines.map(e=>[e,{model:'fixture',ceiling:20000}]));
 let calls=0;
 const ask=async({onAttempt,model})=>{
   const event={phase:'dispatch',request:{body:[{model_name:model}]}};
   await onAttempt(event);calls++;
   await assert.rejects(onAttempt(event),/blocked/);
   if(calls===2)return {ok:false,text:'',error:'timeout',costUsd:0,evidence:{}};
   await onAttempt({phase:'response',response:{fixture:true}});
   return {ok:true,text:'ADCB is an option.',evidence:{attemptCount:1,annotations:[],citationCollection:'recorded'},costUsd:.001};
 };
 const run=(period,extra={})=>collectPeriod(pool,period,{rates,ask,simulate:true,...extra});
 try{
  await assert.rejects(run(1),/approvals/);
  for(const p of pilot)for(const [i,l] of ['en','ar'].entries())await query('INSERT INTO gcc_research.panel_reviews(digest,intent,language,approved,reviewer) VALUES($1,$2,$3,true,$4)',[digest,p.id,l,i+1]);
  await assert.rejects(run(1,{rates:Object.fromEntries(engines.map(e=>[e,{model:'fixture',ceiling:100000}]))}),/budget/);
  assert.equal(calls,0);await run(1);await run(1);assert.equal(calls,108);
  await assert.rejects(run(2),/earlier/);await run(2,{now:new Date(Date.now()+86400000)});assert.equal(calls,216);
  const rows=(await query('SELECT * FROM gcc_research.observations')).rows;
  assert.equal(rows.filter(r=>r.status==='failed'&&r.actual==null).length,1);
  const a=rows.find(r=>r.intent==='banking-01'&&r.status==='answered');
  const app=express();app.use(express.json());const many=async(s,p)=>(await query(s,p)).rows;
  mountResearch(app,{many,one:async(s,p)=>(await many(s,p))[0],requireAdmin:(req,res,next)=>{if(req.headers.authorization!=='fixture')return res.sendStatus(401);req.session={userId:1};next();},wrap:fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next)});
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
  try{
   const origin='http://127.0.0.1:'+server.address().port,base=origin+'/admin/research/gcc';
   const auth={authorization:'fixture'},post=data=>({method:'POST',headers:{...auth,'content-type':'application/json','x-research-review':'1'},body:JSON.stringify(data)});
   assert.equal((await fetch(base)).status,401);assert.equal((await fetch(origin+'/research/methodology/')).status,404);
   const detail=await (await fetch(base+'/answer/'+a.id,{headers:auth})).json();
   const data={brands:detail.suggestions.map(x=>({key:x.key,label:x.key==='ADCB'?'mention':'absent',quote:x.key==='ADCB'?'ADCB':''})),sources:[],claims:[]};
   assert.equal((await fetch(base+'/answer/'+a.id,post(data))).status,204);
   const json=await(await fetch(base+'/export',{headers:auth})).json();assert.equal(json.rows.length,1);assert.ok(!JSON.stringify(json).includes('reviewer'));assert.ok(!json.rows[0].receipt);
   assert.equal((await fetch(base+'/reports',post({kind:'quarterly'}))).status,200);
   const state=await(await fetch(base+'/state?market=AE',{headers:auth})).json();assert.equal(state.stats.reviewed,1);
   if(process.env.GCC_TEST_BROWSER){
    const {default:puppeteer}=await import(process.env.GCC_TEST_BROWSER);
    const browser=await puppeteer.launch({executablePath:process.env.GCC_CHROMIUM||'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
    try{
     const page=await browser.newPage(),errors=[];page.on('pageerror',err=>errors.push(err.message));
     await page.setExtraHTTPHeaders(auth);await page.goto(base);await page.waitForSelector('nav button');
     const tabs=await page.$$eval('nav button',buttons=>buttons.map(b=>b.textContent));assert.equal(tabs.length,14);
     for(const tab of tabs){await page.click('button[data-val="'+tab+'"]');assert.equal(await page.$eval('#heading',el=>el.textContent),tab);}
     await page.click('button[data-val="Data Collection"]');
     await page.select('select[name="industry"]','banking');await page.waitForFunction(()=>document.querySelector('#view')?.textContent.includes('banking-01')&&!document.querySelector('#view')?.textContent.includes('travel-01'));
     await page.click('button[data-act="answer"]');await page.waitForSelector('#evaluation');assert.deepEqual(errors,[]);
    }finally{await browser.close();}
   }
   assert.equal((await fetch(base+'/preview/jordan',{headers:auth})).headers.get('x-robots-tag'),'noindex, nofollow');
  }finally{await new Promise(r=>server.close(r));}
 }finally{await db.close();}
});
