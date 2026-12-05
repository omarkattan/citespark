// Initial editorial roster, deliberately limited. Market-specific and symmetric across languages.
const records={
 banking:[['Emirates NBD','بنك الإمارات دبي الوطني','emiratesnbd.com'],['Al Rajhi Bank','مصرف الراجحي','alrajhibank.com.sa'],['Arab Bank','البنك العربي','arabbank.jo']],
 property:[['Bayut','بيوت','bayut.com'],['Aqar','عقار','sa.aqar.fm'],['OpenSooq','السوق المفتوح','opensooq.com']],
 retail:[['IKEA','إيكيا','ikea.com'],['IKEA','إيكيا','ikea.com'],['IKEA','إيكيا','ikea.com']],
 healthcare:[['Mediclinic','ميديكلينيك','mediclinic.ae'],['Dr. Sulaiman Al Habib','الدكتور سليمان الحبيب','hmg.com'],['Specialty Hospital','المستشفى التخصصي','specialty-hospital.com']],
 travel:[['Rotana','روتانا','rotana.com'],['Hilton','هيلتون','hilton.com'],['Marriott','ماريوت','marriott.com']],
 professional:[['PwC','بي دبليو سي','pwc.com'],['PwC','بي دبليو سي','pwc.com'],['PwC','بي دبليو سي','pwc.com']]
};
const additional={banking:[['ADCB','بنك أبوظبي التجاري','adcb.com'],['Saudi National Bank','البنك الأهلي السعودي','alahli.com'],['Bank al Etihad','بنك الاتحاد','bankaletihad.com']],property:[['Property Finder','بروبرتي فايندر','propertyfinder.ae'],['Bayut Saudi','بيوت السعودية','bayut.sa'],['Bayut Jordan','بيوت الأردن','bayut.jo']],retail:[['Home Centre','هوم سنتر','homecentre.com'],['Home Centre','هوم سنتر','homecentre.com'],['SmartBuy','سمارت باي','smartbuy-me.com']],healthcare:[['Aster','أستر','asterhospitals.ae'],['Mouwasat','المواساة','mouwasat.com'],['Abdali Hospital','مستشفى العبدلي','abdalihospital.com']],travel:[['Hilton','هيلتون','hilton.com'],['Marriott','ماريوت','marriott.com'],['Hilton','هيلتون','hilton.com']],professional:Array(3).fill(['Deloitte','ديلويت','deloitte.com'])};
const variants={'ADCB':['Abu Dhabi Commercial Bank','أبوظبي التجاري'],'Emirates NBD':['Emirates National Bank of Dubai','الإمارات دبي الوطني'],'Bank al Etihad':['Bank al-Etihad','بنك الإتحاد'],'PwC':['PricewaterhouseCoopers','برايس ووترهاوس كوبرز'],'IKEA':['ايكيا','أيكيا'],'Marriott':['ماريوت الدولية'],'OpenSooq':['Open Sooq'],'Property Finder':['بروبرتي فايندر الإمارات']};
export function roster(industry,market){
 const i=['AE','SA','JO'].indexOf(market);
 return [records,additional].map(set=>{const [key,ar,domain]=set[industry][i];return {key,aliases:key==='Aqar'?['Aqar Saudi','منصة عقار','تطبيق عقار']:[key,ar,...(variants[key]||[])],domain};});
}
