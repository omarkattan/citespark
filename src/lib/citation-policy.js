// Keep redirect rows for evidence and recovery. Apply before GROUP BY or LIMIT.
// Only the original Google hosts are in scope. Never trust a lookalike host.
export const googleGotoPattern = '^https?://(www[.])?google[.]com[.]?(:[0-9]+)?/goto([/?#]|$)';
const googleGoto = new RegExp(googleGotoPattern, 'i');
export const isGoogleGoto = value => typeof value === 'string' && googleGoto.test(value);

// Constant SQL fragment, always with alias c. Legacy status can be NULL.
// Do not trust status alone. Older mixed batches also marked direct URLs unresolved.
export const nonGotoSql =
  "(c.url !~* '" + googleGotoPattern + "')";

// resolveAll only returns entries for wrappers. Preserve ordinary links in mixed answers.
export function withResolution(c, result, wrapper, domainOf) {
  if (!wrapper) return c;
  if (!result?.resolved) return {...c,originalUrl:c.url,resolutionStatus:'unresolved',
    metadata:{...c.metadata,resolutionReason:result?.reason || 'No verified destination'}};
  return {...c,originalUrl:c.url,resolutionStatus:'resolved',url:result.url,
    domain:domainOf(result.url) || c.domain,via:c.domain};
}

// A raw redirect and a direct link may converge after local resolution.
// Keep every receipt. Count each final Google URL once per answer only.
export const sourceCountSql =
  "COUNT(DISTINCT (c.run_id, CASE WHEN r.engine IN ('ai_mode','ai_overview') THEN c.url ELSE c.id::text END))";
