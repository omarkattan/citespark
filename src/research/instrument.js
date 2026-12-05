import {semanticText} from './semantic.js';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

export const markets={AE:['United Arab Emirates','الإمارات العربية المتحدة'],SA:['Saudi Arabia','المملكة العربية السعودية'],JO:['Jordan','الأردن']};
const brands={banking:['Visa','فيزا'],property:['OpenSooq','السوق المفتوح'],retail:['IKEA','إيكيا'],healthcare:['Altibbi','الطبي'],travel:['Booking.com','بوكينج.كوم'],professional:['PwC','بي دبليو سي']};
const source=readFileSync(new URL('./panel-v1.txt',import.meta.url),'utf8');
export const digest=createHash('sha256').update(JSON.stringify([source,markets,brands,'renderer-v1'])).digest('hex');
export const engines=['chatgpt','gemini','perplexity'];
export const panel=[];
let industry,index;
for(const line of source.trim().split('\n')){
  if(line.startsWith('# ')){industry=line.slice(2);index=0;continue;}
  const [en,ar]=line.split('|');index++;
  panel.push({id:industry+'-'+String(index).padStart(2,'0'),industry,en:en.replace('{brand}',brands[industry][0]),ar:ar.replace('{brand}',brands[industry][1]),branded:en.includes('{brand}'),stage:index<=8?'discovery':index<=12?'comparison':index<=16?'requirements':'decision'});
}
export function question(p,market,lang){
  if(!markets[market]||!['en','ar'].includes(lang))throw Error('Unknown locale');
  return lang==='ar'?'في '+markets[market][1]+'، '+p.ar:'In '+markets[market][0]+', '+p.en[0].toLowerCase()+p.en.slice(1);
}
export const pilot=panel.filter(p=>p.id.endsWith('-01')).map((p,i)=>({...p,market:Object.keys(markets)[i%3]}));
export function schedule(){
  return pilot.flatMap(p=>['en','ar'].flatMap(lang=>engines.flatMap(engine=>[1,2].flatMap(period=>[1,2,3].map(rep=>({intent:p.id,market:p.market,lang,engine,period,rep,prompt:question(p,p.market,lang)}))))));
}
// Flag similar vocabulary for editorial adjudication. Exact human meaning still needs review.
export function duplicateCandidates(rows){
 const stop=new Set('which where can i a the who for to me my with are an in offer ما من أين التي في على عن'.split(' '));
 const tokens=s=>new Set(semanticText(s).match(/[\p{L}\p{N}]+/gu)?.filter(t=>!stop.has(t)));
 const out=[];
 for(const [i,p] of rows.entries())for(const q of rows.slice(i+1)){
   if(['en','ar'].some(l=>{const a=tokens(p[l]),b=tokens(q[l]);return [...a].filter(v=>b.has(v)).length/new Set([...a,...b]).size>=0.55;}))out.push([p.id,q.id]);
 }
 return out;
}
export const fullPilot=panel.filter(p=>[1,2,9,13,17].includes(Number(p.id.split('-').at(-1)))).map((p,i)=>({...p,market:Object.keys(markets)[i%3]}));
