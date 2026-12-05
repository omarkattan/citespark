// Canonicalize common buyer-language paraphrases before a token-overlap check.
// These editorial candidates never automatically delete an intent.
export function semanticText(text){
 const families=[
  [/\b(?:providers?|companies|firms|agencies)\b/gu,'provider'],
  [/\b(?:purchase|buying|buy|purchasing)\b/gu,'buy'],
  [/\b(?:renting|rental|rent|lease|leasing)\b/gu,'rent'],
  [/\b(?:cost|costs|fees|charges|prices|pricing)\b/gu,'price'],
  [/\b(?:book|reserve|schedule)\b/gu,'book'],
  [/\b(?:suggest|recommend|consider)\b/gu,'suggest'],
  [/\b(?:abroad|overseas|internationally)\b/gu,'abroad'],
  [/\b(?:wire|money) transfers?\b|\bremittances?\b/gu,'remittance'],
  [/استئجار|تأجير|إيجار/gu,'ايجار'],[/رسوم|تكاليف|أسعار/gu,'سعر'],
  [/مؤسسات|جهات|شركات/gu,'شركة']
 ];
 return families.reduce((s,[pattern,v])=>s.replace(pattern,v),text.toLowerCase().normalize('NFKC'));
}
