// Disposable staging only. Do not connect to a hosted database or use provider credentials.
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initdb,pg_ctl} from '@embedded-postgres/linux-x64';

export function temporaryDatabase() {
 if(process.env.DATABASE_URL || process.env.SMOKE_DATABASE_URL || process.env.CITED_ISOLATED_STAGE!=='1')
   throw Error('Expected an isolated instance with no configured database');
 const root=mkdtempSync(join(tmpdir(),'cited-pg-')),dir=join(root,'data');
 const pw=randomBytes(24).toString('hex'),file=join(root,'pw');
 writeFileSync(file,pw,{mode:0o600});
 execFileSync(initdb,['-D',dir,'-U','stage','--no-locale','-E','UTF8','--auth=scram-sha-256','--pwfile='+file],{stdio:'inherit'});
 rmSync(file);
 execFileSync(pg_ctl,['-D',dir,'-l',join(root,'postgres.log'),'-o','-p 55437 -h 127.0.0.1 -k '+root+' -c shared_buffers=16MB -c max_connections=30','-w','start'],{stdio:'inherit'});
 return {url:'postgres://stage:'+pw+'@127.0.0.1:55437/postgres',close(){
  execFileSync(pg_ctl,['-D',dir,'-m','fast','-w','stop'],{stdio:'inherit'});
  rmSync(root,{recursive:true,force:true});
 }};
}
