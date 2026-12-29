import {spawnSync} from 'node:child_process';
import {readdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {temporaryDatabase} from './local.mjs';
import chromium from '@sparticuz/chromium';

const env={PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:'test',TZ:'UTC',
 DATABASE_URL:'postgresql://invalid@127.0.0.1:1/unused',MOCK_MODE:'false',
 PGLITE_MODULE:fileURLToPath(import.meta.resolve('@electric-sql/pglite')),
 JSDOM_MODULE:fileURLToPath(import.meta.resolve('jsdom')),
 NODE_OPTIONS:'--import=./scripts/staging/offline.mjs'};
env.GCC_TEST_PGLITE=env.PGLITE_MODULE;
env.GCC_TEST_BROWSER='puppeteer-core';
env.GCC_CHROMIUM=await chromium.executablePath();
env.LD_LIBRARY_PATH=process.env.LD_LIBRARY_PATH||'';
const results=[];
function run(file,extra={},args=[]){
 const r=spawnSync(process.execPath,['--test-reporter=tap','scripts/'+file,...args],
 {env:{...env,...extra},timeout:120000,encoding:'utf8',maxBuffer:8*1024*1024});
 const out=(r.stdout||'')+'\n'+(r.stderr||'');
 const passed=Number(out.match(/^# pass (\d+)/m)?.[1]||out.match(/(\d+) checks passed/)?.[1]||out.match(/(\d+) passed,/)?.[1]||0);
 const skipped=Number(out.match(/^# skipped (\d+)/m)?.[1]||0);
 const ok=r.status===0&&!r.error;
 results.push({file,ok,passed,skipped});
 if(!ok){
  const details=out.split('\n').filter(x=>!x.startsWith('ok ')&&!x.startsWith('# Subtest:')&&!x.startsWith('  ok  '));
  console.log('STAGE_FAIL '+file+' '+(r.error?.message||r.signal||'')+' '+details.join('\n').trim().slice(0,2500));
 }
 if(skipped)console.log('STAGE_SKIP',file,skipped);
 if(results.length%20===0 || /google-goto|provider-evidence|smoke-cycle|gcc-database|^test.js/.test(file))console.log('STAGE_PROGRESS',results.length,file,ok,passed);
}
const files=readdirSync('scripts').filter(f=>/^test-.*\.[cm]?js$/.test(f)).sort();
run('test.js');
for(const f of files)run(f);
const pg=temporaryDatabase();
try{run('smoke-cycle.js',{SMOKE_DATABASE_URL:pg.url},['--run']);}finally{pg.close();}
const summary={files:results.length,passed:results.reduce((n,x)=>n+x.passed,0),skipped:results.reduce((n,x)=>n+x.skipped,0),failures:results.filter(x=>!x.ok).map(x=>x.file)};
console.log('STAGE_SUMMARY '+JSON.stringify(summary));
writeFileSync('.stage-results.json',JSON.stringify({summary,results}));
if(summary.failures.length||summary.skipped)process.exitCode=1;
