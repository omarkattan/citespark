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
