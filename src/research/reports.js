import {groups} from './evaluate.js';
export const templates={
 monthly:['New observations','Brand visibility trends','English and Arabic','Citation changes','Emerging findings','Statistical limitations'],
 quarterly:['Executive summary','Methodology','Industry comparisons','Cross-engine analysis','Country comparisons','Recommendation behaviour','Citation reliability','Implications for businesses','Limitations','Data and methodology'],
 annual:['Long-term trends','Changes in platform behaviour','Markets and industries','Research conclusions','Future study priorities']
};
export const pages=['gcc-ai-search-visibility-index','methodology','uae','saudi-arabia','jordan','english-vs-arabic','ai-search-citation-study'];
export function draft(kind,stats,filters,now=new Date()){
 if(!Object.hasOwn(templates,kind)||!stats.reviewed)throw Object.assign(Error('At least one reviewed research observation and a recognized report type are required.'),{status:400});
 const cross=stats.pairs||[],notes={
 'New observations':{reviewed:stats.reviewed,scheduled:stats.attempted},
 'Executive summary':{reviewed:stats.reviewed,scheduled:stats.attempted,signals:stats.insights},
 'Brand visibility trends':cross.filter(p=>p.axis==='period'),
 'English and Arabic':cross.filter(p=>p.axis==='lang'),
 'Citation changes':cross.filter(p=>p.axis==='period'&&p.sourceOverlap!==null),
 'Emerging findings':stats.insights,'Cross-engine analysis':cross.filter(p=>p.axis==='engine'),
 'Industry comparisons':[...groups(stats.metrics,m=>m.stratum[1])].map(([industry,metrics])=>({industry,metrics})),
 'Country comparisons':[...groups(stats.metrics,m=>m.stratum[0])].map(([market,metrics])=>({market,metrics})),
 'Recommendation behaviour':stats.metrics,'Citation reliability':stats.claims,
 'Research conclusions':stats.insights,'Markets and industries':stats.metrics,
 'Methodology':'See fixed panel, sampling and denominators in the methodology download.',
 'Data and methodology':['/admin/research/gcc/export','/admin/research/gcc/preview/methodology'],
 };
 const limitations='Fixed purposive panel. Country, industry and engine comparisons require matched coverage. Two dates cannot characterize a long-term trend.';
 return {status:'draft',kind,generated:now.toISOString(),filters,sections:templates[kind].map(title=>({title,observations:notes[title]??(/limitation/i.test(title)?limitations:[])})),observations:stats,interpretations:[],hypotheses:[],limitations,attribution:'Produced by Cited.ae, which sells AI visibility monitoring software.'};
}
