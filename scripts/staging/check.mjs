import {spawnSync,execFileSync} from 'node:child_process';
import {readdirSync,writeFileSync,mkdtempSync,symlinkSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {temporaryDatabase} from './local.mjs';
import chromium from '@sparticuz/chromium';

const env={PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:'test',TZ:'UTC',
 DATABASE_URL:'postgresql://invalid@127.0.0.1:1/unused',MOCK_MODE:'false',
 PGLITE_MODULE:fileURLToPath(import.meta.resolve('@electric-sql/pglite')),
 JSDOM_MODULE:fileURLToPath(import.meta.resolve('jsdom')),
 NODE_OPTIONS:'--import='+process.cwd()+'/scripts/staging/offline.mjs'};
env.GCC_TEST_PGLITE=env.PGLITE_MODULE;
env.GCC_TEST_BROWSER='puppeteer-core';
env.GCC_CHROMIUM=await chromium.executablePath();
env.LD_LIBRARY_PATH=process.env.LD_LIBRARY_PATH||'';

// Reproduce failures using the clean, immutable pre-change tree with the same dependencies.
const baseline='df6fa58072766890dab543570fa3d85db871ab71';
const clean=mkdtempSync('/tmp/cited-base-');
if(spawnSync('git',['cat-file','-e',baseline+'^{tree}']).status!==0)
 execFileSync('git',['fetch','--no-tags','--depth=1','https://github.com/omarkattan/citespark.git',baseline]);
const archive=execFileSync('git',['archive',baseline],{maxBuffer:150*1024*1024});
execFileSync('tar',['-xf','-','-C',clean],{input:archive});
symlinkSync(process.cwd()+'/node_modules',clean+'/node_modules','dir');
const results=[];
function execute(file,cwd,extra={},args=[]){
 const standalone=file==='test.js'||file==='smoke-cycle.js';
 const flags=standalone?[]:['--test','--test-force-exit','--test-timeout=30000','--test-reporter=tap'];
 const r=spawnSync(process.execPath,[...flags,'scripts/'+file,...args],
 {cwd,env:{...env,...extra},timeout:60000,encoding:'utf8',maxBuffer:12*1024*1024});
 const out=(r.stdout||'')+'\n'+(r.stderr||'');
 const passed=Number(out.match(/^# pass (\d+)/m)?.[1]||out.match(/(\d+) checks passed/)?.[1]||out.match(/(\d+) passed,/)?.[1]||0);
 const skipped=Number(out.match(/^# skipped (\d+)/m)?.[1]||0);
 const failed=Number(out.match(/^# fail (\d+)/m)?.[1]||out.match(/(\d+) failed/)?.[1]||0);
 const cancelled=Number(out.match(/^# cancelled (\d+)/m)?.[1]||0);
 const ok=r.status===0&&!r.error&&!failed&&!cancelled&&!skipped;
 const errors=out.split('\n').filter(x=>/^(\s*not ok |\s*FAIL |[ ]*error: |[ ]*(Reference|Syntax|Type)?Error: |  code: |[ ]*failureType: )/.test(x))
  .map(x=>x.replaceAll(cwd,'<root>').replace(/^not ok \d+ - /,'').trim().slice(0,170));
 if(r.error||r.signal)errors.push(r.error?.code||r.signal);
 if(!ok&&!errors.length)errors.push(out.trim().slice(0,170));
 return {ok,passed,skipped,failed,cancelled,errors};
}
function run(file,extra={},args=[]){
 const result=execute(file,process.cwd(),extra,args);
 let previous=null,existing=false;
 if(!result.ok&&file!=='test-google-goto.js'&&file!=='test-google-citation-sql.js'&&file!=='smoke-cycle.js'){
  previous=execute(file,clean,extra,args);
  // A repaired case must not turn a separate, unchanged failure into a new one.
  // Match every remaining failure by its TAP name and diagnostics, with multiplicity.
  const groups=xs=>{
    const list=[];
    for(const item of xs){
      if(!list.length||!/^((failureType|code|error):|[A-Za-z]*Error:)/.test(item))list.push([]);
      list.at(-1).push(item);
    }
    return list.map(x=>JSON.stringify(x));
  };
  const old=groups(previous.errors),current=groups(result.errors);
  const improved=result.failed>0 && result.failed<previous.failed &&
    result.passed-previous.passed===previous.failed-result.failed &&
    result.skipped===previous.skipped && result.cancelled===previous.cancelled &&
    current.length===result.failed && current.every(x=>{
      const i=old.indexOf(x);if(i<0)return false;
      old.splice(i,1);return true;
    });
  existing=!previous.ok&&(JSON.stringify(previous)===JSON.stringify(result)||improved);
 }
 results.push({file,...result,existing,previous});
 if(!result.ok)console.log('CHECK_'+(existing?'BASE':'NEW')+' '+file+' '+JSON.stringify(result).slice(0,460)+(previous&&!existing?' original='+JSON.stringify(previous).slice(0,260):''));
 if(results.length%20===0 || /google-|provider-evidence|smoke-cycle|gcc-database|^test.js/.test(file))console.log('CHECK_PROGRESS',results.length,file,result.ok,result.passed);
}
const files=readdirSync('scripts').filter(f=>/^test-.*\.[cm]?js$/.test(f)).sort();
for(const file of ['test.js',...files.filter(f=>f.startsWith('test-google-')||f==='test-provider-evidence.js'),...files.filter(f=>!f.startsWith('test-google-')&&f!=='test-provider-evidence.js')])run(file);
const pg=temporaryDatabase();
try{run('smoke-cycle.js',{SMOKE_DATABASE_URL:pg.url},['--run']);}finally{pg.close();}
const sum=key=>results.reduce((n,x)=>n+x[key],0);
const summary={files:results.length,passed:sum('passed'),failed:sum('failed'),skipped:sum('skipped'),cancelled:sum('cancelled'),baselineFiles:results.filter(x=>x.existing).length,regressions:results.filter(x=>!x.ok&&!x.existing).map(x=>x.file)};
console.log('CHECK_SUMMARY '+JSON.stringify(summary));
writeFileSync('.stage-results.json',JSON.stringify({summary,results}));
rmSync(clean,{recursive:true,force:true});
// A staging preview may show pre-existing failures. Never use this as a release gate.
if(summary.regressions.length)process.exitCode=1;
