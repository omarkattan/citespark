import './offline.mjs';
import {temporaryDatabase} from './local.mjs';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {Server} from 'node:http';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import bcrypt from 'bcryptjs';

const password=process.env.STAGE_ACCESS;
if(!password||password.length<18||process.env.DATAFORSEO_LOGIN||process.env.DATAFORSEO_PASSWORD)
 throw Error('Staging requires access protection and no provider credentials');
const database=temporaryDatabase();
process.env.DATABASE_URL=database.url;
process.env.MOCK_MODE='true';
process.env.SESSION_SECRET=randomBytes(36).toString('hex');
process.env.NODE_ENV='production';
const client=new pg.Client({connectionString:database.url});
await client.connect();
await client.query(readFileSync('src/db/schema.sql','utf8'));
const org=await client.query("insert into orgs(name,internal) values ('Staging',true) returning id");
await client.query("insert into users(org_id,email,password_hash) values ($1,'staging@example.com',$2)",[org.rows[0].id,await bcrypt.hash(password,10)]);
// A synthetic pair of Google answers for verifying the live source endpoint.
const project=(await client.query("insert into projects(org_id,name,domain,brand_name,market,engines) values ($1,'Citation QA • simulated','example.org','Example','AE',ARRAY['ai_mode','ai_overview']) returning id",[org.rows[0].id])).rows[0].id;
const entity=(await client.query("insert into entities(project_id,name,domain,kind) values ($1,'Example','example.org','owned') returning id",[project])).rows[0].id;
const prompt=(await client.query("insert into prompts(project_id,text) values ($1,'Which publications cover this topic?') returning id",[project])).rows[0].id;
const batch=(await client.query("insert into measurement_batches(project_id,cycle_date,status,completed_at,legacy) values ($1,CURRENT_DATE,'completed',now(),true) returning id",[project])).rows[0].id;
for(const engine of ['ai_mode','ai_overview']){
 const run=(await client.query("insert into runs(project_id,prompt_id,engine,response_text,measurement_id,citation_evidence) values ($1,$2,$3,'Example publishes a guide on the topic. This answer is simulated.',$4,$5) returning id",[project,prompt,engine,batch,{citationCollection:'recorded'}])).rows[0].id;
 await client.query("insert into mentions(run_id,entity_id,mentioned) values ($1,$2,true)",[run,entity]);
 await client.query(`insert into citations(run_id,domain,url,original_url,position,resolution_status) values
 ($1,'google.com','https://google.com/goto?url=opaque','https://google.com/goto?url=opaque',1,'unresolved'),
 ($1,'example.org','https://example.org/guide','https://example.org/guide',2,'direct'),
 ($1,'example.org','https://example.org/guide','https://google.com/goto?url=resolved',3,'resolved')`,[run]);
}
await client.end();
const required=Buffer.from('Basic '+Buffer.from('staging:'+password).toString('base64'));
const emit=Server.prototype.emit;
Server.prototype.emit=function(event,...args){
 if(event==='request'){
  const [req,res]=args;
  res.setHeader('X-Robots-Tag','noindex, nofollow');
  res.setHeader('Cache-Control','private, no-store');
  const provided=Buffer.from(req.headers.authorization||'');
  if(req.url!=='/healthz'&&(provided.length!==required.length||!timingSafeEqual(provided,required))){
   res.writeHead(401,{'WWW-Authenticate':'Basic realm="Staging"'});res.end('Staging access required');return true;
  }
  if(req.url==='/staging-checks.json'){
   res.setHeader('Content-Type','application/json');res.end(readFileSync('.stage-results.json'));return true;
  }
  delete req.headers.authorization;
 }
 return emit.call(this,event,...args);
};
await import('../../src/server.js');
const base='http://127.0.0.1:'+process.env.PORT;
const health=await fetch(base+'/healthz');
const locked=await fetch(base+'/');
const home=await fetch(base+'/',{headers:{Authorization:required.toString()}});
const login=await fetch(base+'/api/login',{method:'POST',headers:{Authorization:required.toString(),'Content-Type':'application/json','X-Forwarded-Proto':'https'},body:JSON.stringify({email:'staging@example.com',password})});
console.log('STAGE_HTTP',health.status,locked.status,home.status,login.status);
if(!health.ok||locked.status!==401||!home.ok||!login.ok)throw Error('Staging verification failed');

const cookie=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
const response=await fetch(base+'/api/projects/'+project+'/sources',{headers:{Authorization:required.toString(),Cookie:cookie,'X-Forwarded-Proto':'https'}});
const sources=await response.json();
if(!response.ok||sources.length!==1||sources[0].domain!=='example.org'||sources[0].citations!==2)throw Error('Staging source-count check failed: '+response.status);
console.log('STAGE_SOURCE_OK 6 raw links, 2 distinct Google citations, 1 publisher');
