import {isGoogleGoto} from './citation-policy.js';
import {randomUUID} from 'node:crypto';
import 'dotenv/config';
import { googleLocale } from './google-locale.js';

/**
 * DataForSEO AI Optimization API client.
 *
 * IMPORTANT: the exact JSON shape of LLM Responses payloads changes as
 * DataForSEO ships updates. Rather than hard-coding a path like
 * tasks[0].result[0].items[0].sections[0].text, this module walks the
 * response tree and collects anything that looks like answer text or a
 * source URL. Log a raw payload once against your account and tighten
 * the parser if you want stricter extraction.
 */

const BASE = 'https://api.dataforseo.com/v3';

/**
 * Every surface DataForSEO can reach, in the order most people should add them.
 *
 *   kind 'llm'  -> ai_optimization/{path}/llm_responses/live
 *   kind 'serp' -> the SERP API, for Google's own AI surfaces
 *
 * Copilot, Grok, DeepSeek and Meta AI are not available through DataForSEO,
 * so they are deliberately absent rather than stubbed.
 */
export const ENGINES = {
  chatgpt: {
    label: 'ChatGPT',
    kind: 'llm',
    path: 'chat_gpt',
    model: process.env.MODEL_CHATGPT || null,
    supportsCountry: true,
    note: 'The largest surface by usage. Start here.'
  },
  ai_overview: {
    label: 'Google AI Overview',
    kind: 'serp',
    mode: 'overview',
    note: 'The summary above Google results. Only appears for some queries, and an absence is itself a finding.'
  },
  ai_mode: {
    label: 'Google AI Mode',
    kind: 'serp',
    mode: 'ai_mode',
    note: 'Google\'s conversational search. Growing fast and largely unmeasured by other tools.'
  },
  perplexity: {
    label: 'Perplexity',
    kind: 'llm',
    path: 'perplexity',
    model: process.env.MODEL_PERPLEXITY || null,
    supportsCountry: true,
    note: 'Leans hardest on freshly crawled pages, so it moves first when you publish.'
  },
  gemini: {
    label: 'Gemini',
    kind: 'llm',
    path: 'gemini',
    // Observed: DataForSEO rejects several plausible Gemini model strings with
    // "Invalid Field: 'model_name'". Omitting it lets them pick a valid default,
    // which is more durable than chasing their supported list.
    model: process.env.MODEL_GEMINI || null,
    // Observed: Gemini rejects web_search_country_iso_code the same way Claude
    // does, failing 100% of calls with "Invalid Field". That is a rejection of
    // our request, not a provider outage, and it was being reported to
    // customers as Gemini being unreliable.
    supportsCountry: false,
    note: 'Favours Google surfaces, so your Business Profile and entity consistency matter here.'
  },
  claude: {
    label: 'Claude',
    kind: 'llm',
    path: 'claude',
    model: process.env.MODEL_CLAUDE || null,
    // Observed: Claude's endpoint rejects web_search_country_iso_code outright.
    supportsCountry: false,
    note: 'Smaller reach, but heavily used in B2B and professional services.'
  }
};

export const ENGINE_IDS = Object.keys(ENGINES);

/** SERP calls want a location name, not an ISO code. */
export const LOCATIONS = {
  AE: 'United Arab Emirates', SA: 'Saudi Arabia', QA: 'Qatar', KW: 'Kuwait',
  BH: 'Bahrain', OM: 'Oman', EG: 'Egypt', JO: 'Jordan', GB: 'United Kingdom', US: 'United States',
  IN: 'India', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy',
  NL: 'Netherlands', CA: 'Canada', AU: 'Australia', IE: 'Ireland',
  ZA: 'South Africa', SG: 'Singapore', PK: 'Pakistan', TR: 'Turkey',
  MY: 'Malaysia', ID: 'Indonesia', PH: 'Philippines', NG: 'Nigeria', KE: 'Kenya'
};

export const MOCK = String(process.env.MOCK_MODE || '').toLowerCase() === 'true';

/**
 * The cities Google will actually accept, per country.
 *
 * A hand-written list would be a guess, and a location string Google does not
 * recognise is rejected outright rather than rounded to the nearest place, so
 * the guess would surface as a whole engine returning nothing. This endpoint
 * is free, so ask instead. Cached for a day because the list barely moves.
 *
 * Returns the full location_name verbatim ("Dubai,Dubai,United Arab
 * Emirates") because that exact string is what gets sent back to the SERP
 * call. Never reassemble it from parts.
 */
const LOCATION_CACHE_MS = Number(process.env.LOCATION_CACHE_MS || 24 * 60 * 60 * 1000);
const locationCache = new Map(); // ISO -> { at, cities }

export async function googleLocations(iso) {
  const key = String(iso || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(key)) return [];

  const hit = locationCache.get(key);
  if (hit && Date.now() - hit.at < LOCATION_CACHE_MS) return hit.cities;

  const res = await fetch(`${BASE}/serp/google/locations/${key}`, { headers: { Authorization: authHeader() } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const task = json?.tasks?.[0];
  if (!task || task.status_code >= 40000) throw new Error(task?.status_message || 'Locations lookup failed');

  /**
   * Which types count as "a place you could be asked from".
   *
   * Measured, not guessed: the UAE list returns Neighborhood, District, City,
   * Province, Municipality, Airport and Country. An earlier filter here named
   * only city, municipality, town, borough and neighborhood, which silently
   * dropped all 47 UAE districts and all 7 emirates. Airports are excluded
   * because nobody's buyers are in one, and Country is already the default
   * option above the list.
   */
  const PLACES = /^(city|district|province|state|region|municipality|town|borough|neighborhood|county)$/i;

  const cities = (task.result || [])
    .filter((r) => r.country_iso_code === key && PLACES.test(String(r.location_type || '').trim()))
    .map((r) => ({
      name: r.location_name,
      // The trailing country is noise in a dropdown that already sits under a
      // country picker, and the middle part is the region, which is worth
      // keeping because plenty of countries repeat a city name.
      label: String(r.location_name).replace(/,[^,]*$/, ''),
      type: r.location_type
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  locationCache.set(key, { at: Date.now(), cities });
  return cities;
}

/** Transient upstream failures get this many extra attempts. */
const RETRIES = Number(process.env.ENGINE_RETRIES || 2);

/**
 * model_name is REQUIRED on every LLM Responses call, and DataForSEO reports
 * a missing required field as "Invalid Field", which is easy to misread as
 * "this field is not allowed". Omitting it breaks every engine at once.
 *
 * Rather than hard-coding names that go stale, ask DataForSEO which models
 * exist. That endpoint is free (cost: 0) and returns web_search_supported
 * per model, which matters because a model without web search returns no
 * citations, and citations are the product.
 */
const MODEL_CACHE_MS = Number(process.env.MODEL_CACHE_MS || 6 * 60 * 60 * 1000);
const modelCache = new Map(); // engine -> { model, list, at }

/** Last-resort names if the models endpoint is unreachable. */
const FALLBACK_MODEL = {
  chatgpt: 'gpt-4.1-mini',
  perplexity: 'sonar',
  claude: 'claude-sonnet-4-0',
  gemini: 'gemini-2.5-flash'
};

/**
 * Prefer a model that can search the web, is not a reasoning model (those
 * cost more and answer no better for this), and carries a stable alias
 * rather than a dated snapshot that will be retired.
 */
/**
 * Which model to ask, when the caller has not pinned one.
 *
 * This used to add points for anything named mini, flash, haiku or small, on
 * the reasoning that they are cheaper. Measured against a live project, that
 * pinned ChatGPT to gpt-4o-mini, which returned citations on 24% of answers
 * against Perplexity's 100% and Google's 90%. Citations are the product, so
 * the saving was buying the wrong thing.
 *
 * The tiers below prefer a standard model over both the small variants and
 * the largest ones: small cites too little, and the largest cost far more per
 * cycle without evidence yet that they cite better. Set MODEL_CHATGPT and the
 * rest to override any of this.
 */
const SMALL = /(^|[-_])(mini|flash|lite|haiku|small|nano)([-_]|$)/i;
const LARGEST = /(^|[-_])(opus|ultra|pro)([-_]|$)/i;
// A preview can change under us or be withdrawn mid-cycle, which would break
// the trend without anyone touching the settings.
const UNSTABLE = /(preview|experimental|beta|alpha|latest)/i;

function scoreModel(m) {
  const name = String(m.model_name || '');
  let score = 0;
  if (m.web_search_supported) score += 100;
  if (!m.reasoning) score += 20;
  // An undated alias keeps pointing at the current snapshot, so it does not
  // silently pin us to a model that ages out.
  if (!/\d{4}-\d{2}-\d{2}|\d{8}/.test(name)) score += 10;

  if (UNSTABLE.test(name)) score -= 15;
  return score;
}

/** Standard beats small, and beats the largest on cost, at equal version. */
export function tierOf(name) {
  if (SMALL.test(name)) return 0;
  if (LARGEST.test(name)) return 1;
  return 2;
}

/**
 * Ordered keys rather than one number, because a newer generation should beat
 * a bigger old one: a 3.6 flash is a better bet than a 2.5 pro, while at the
 * same generation the standard model beats both the mini and the largest.
 * Folding those into a single score made the tier outrank the generation.
 */
export function betterModel(a, b) {
  return (
    scoreModel(b) - scoreModel(a) ||
    Math.floor(versionOf(b.model_name)) - Math.floor(versionOf(a.model_name)) ||
    tierOf(b.model_name) - tierOf(a.model_name) ||
    versionOf(b.model_name) - versionOf(a.model_name) ||
    // Deterministic last resort, so two equal models do not swap between runs
    // and quietly change what the trend is comparing.
    String(a.model_name).localeCompare(String(b.model_name))
  );
}

/**
 * Applied after scoring: same score, prefer the later version.
 *
 * Versions come both dotted and hyphenated, so claude-sonnet-4-6 is 4.6 and
 * claude-sonnet-5 is 5.0. Taking the largest number instead of the first
 * ranked 4-6 above 5, which is backwards.
 */
function versionOf(name) {
  const m = /(?:^|[-_ ])(\d+)(?:[.\-_](\d+))?/.exec(String(name).replace(/\d{4}-\d{2}-\d{2}|\d{8}/g, ''));
  if (!m) return 0;
  return Number(m[1]) + (m[2] ? Number(m[2]) / 10 : 0);
}

export async function listModels(engine) {
  const cfg = ENGINES[engine];
  if (!cfg || cfg.kind !== 'llm') return [];
  const res = await fetch(`${BASE}/ai_optimization/${cfg.path}/llm_responses/models`, {
    headers: { Authorization: authHeader() },signal:AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const list = json?.tasks?.[0]?.result || [];
  if (!Array.isArray(list) || !list.length) throw new Error('No models returned');
  return list;
}

export async function resolveModel(engine, cfg, override = null) {
  // A per-project choice beats the environment pin: the pin is the fleet
  // default and the brake, the override is one project deciding with the
  // price in front of it. The cycle cost cap still guards both.
  if (override) return override;
  if (cfg.model) return cfg.model; // explicit env override always wins
  if (MOCK) return FALLBACK_MODEL[engine] || 'mock-model'; // no network in mock mode

  const cached = modelCache.get(engine);
  if (cached && Date.now() - cached.at < MODEL_CACHE_MS) return cached.model;

  try {
    const list = await listModels(engine);
    const best = [...list].sort(betterModel)[0];
    const model = best?.model_name || FALLBACK_MODEL[engine];
    modelCache.set(engine, { model, list, at: Date.now() });
    console.log(`Resolved ${engine} model: ${model} (from ${list.length} available)`);
    return model;
  } catch (err) {
    const model = FALLBACK_MODEL[engine];
    // Cache the fallback briefly so a broken endpoint is not hit on every call.
    modelCache.set(engine, { model, list: [], at: Date.now() - MODEL_CACHE_MS + 60000 });
    console.warn(`Could not list ${engine} models (${err.message}), falling back to ${model}`);
    return model;
  }
}

function authHeader() {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  const token = Buffer.from(`${login}:${password}`).toString('base64');
  return `Basic ${token}`;
}

/**
 * Structured parse of a task result.
 *
 * Verified against a live ChatGPT llm_responses payload (August 2026):
 *   task.result[0].items[]           type: "message"
 *     .sections[]                    type: "text", holds .text and .annotations[]
 *       .annotations[]               { title, url, start_index, end_index, text }
 *   task.result[0].fan_out_queries[] the searches the engine actually ran
 *
 * Citations come from annotations in character order, which is the order they
 * appear in the answer. The tree walk below is kept as a fallback for engines
 * whose shape differs or changes.
 */
export function parseStructured(result) {
  if (!Array.isArray(result) || !result.length) return null;
  const texts = [];
  const annotations = [];
  const fanOut = [];

  for (const res of result) {
    for (const q of res.fan_out_queries || []) {
      if (typeof q === 'string' && q.trim()) fanOut.push(q.trim());
    }
    for (const item of res.items || []) {
      if(item.type && item.type!=='message')continue;
      for (const section of item.sections || []) {
        if (typeof section.text === 'string' && section.text.trim()) {
          texts.push(section.text.trim());
        }
        for (const a of section.annotations || []) {
          if (a?.url) annotations.push({ ...a, at: a.start_index ?? 0 });
        }
      }
    }
  }

  if (!texts.length) return null;
  annotations.sort((a, b) => a.at - b.at);
  return { text: texts.join('\n\n'), annotations, fanOut };
}

/**
 * Assemble the answer text for a Google AI surface.
 *
 * The generic tree walk below hoovers up every text-ish field in the payload,
 * and for AI Mode that is not one answer: it is the answer PLUS Google's own
 * truncated previews of collapsed blocks ("strategy, management, c...") PLUS
 * the same figures rendered twice more in styled variants ("15% to 25%" as
 * plain text, spaced characters and mathematical glyphs). One stored answer
 * carried all three, which read as our measurement being broken when it was
 * our assembly repeating Google's furniture.
 *
 * When the payload carries a markdown rendering of an item, that IS the
 * answer as shown, so it is used alone. The tree walk stays as the fallback,
 * with exact-duplicate fragments dropped, because a fragment appearing twice
 * is the same evidence once.
 */
function googleAnswerText(block) {
  const md = [];
  (function walk(node) {
    if (node == null) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'object') {
      if (typeof node.markdown === 'string' && node.markdown.trim().length > 40) {
        md.push(node.markdown.trim());
        return; // markdown already contains this subtree's content
      }
      Object.values(node).forEach(walk);
    }
  })(block);
  if (md.length) return dedupeFragments(md).join('\n\n').trim();
  return dedupeFragments(collectText(block)).join('\n\n').trim();
}

function dedupeFragments(fragments) {
  const seen = new Set();
  return fragments.filter((f) => {
    const key = f.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Fallback: recursively collect plausible answer text from an arbitrary tree. */
function collectText(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out);
    return out;
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      const k = key.toLowerCase();
      if (typeof value === 'string' && value.trim().length > 0) {
        if (k === 'text' || k === 'content' || k === 'message' || k === 'answer') {
          out.push(value.trim());
        }
      } else {
        collectText(value, out);
      }
    }
  }
  return out;
}

/** Recursively collect URLs from url-ish keys, then fall back to a text scan. */
function collectUrls(node, out = []) {
  if (node == null) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectUrls(item, out);
    return out;
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      const k = key.toLowerCase();
      if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
        if (k.includes('url') || k.includes('link') || k.includes('source') || k.includes('cit')) {
          out.push(value);
        }
      } else {
        collectUrls(value, out);
      }
    }
  }
  return out;
}

/**
 * Things that are never a source.
 *
 * The collector walks the whole response for keys containing "url", which
 * sweeps up the API's own envelope, image CDNs and asset hosts alongside the
 * actual citations. api.dataforseo.com appeared 873 times as a "source",
 * which is our plumbing showing through into a customer's findings.
 */
const NOT_A_SOURCE = [
  // our own infrastructure and the provider's
  'api.dataforseo.com',
  'dataforseo.com',
  'cited.ae',
  // image and asset CDNs
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
  'googleusercontent.com',
  'gstatic.com',
  'ggpht.com',
  'ytimg.com',
  'fbcdn.net',
  'cdninstagram.com',
  'licdn.com',
  'twimg.com',
  'w3.org',
  'schema.org'
];

/** Search and account pages are navigation, not a publisher's answer. */
const NOT_A_PAGE = [
  /^https?:\/\/(www\.)?google\.[a-z.]+\/search(\?|\/|$)/i,
  // Google's own answer viewer, which is the surface rather than a publisher.
  // Matched explicitly rather than relying on it starting with "search".
  /^https?:\/\/(www\.)?google\.[a-z.]+\/searchviewer/i,
  /^https?:\/\/(www\.)?google\.[a-z.]+\/maps/i,
  /^https?:\/\/(www\.)?google\.[a-z.]+\/?$/i,
  /^https?:\/\/(www\.)?bing\.com\/search/i,
  /\.(png|jpe?g|gif|webp|svg|ico|css|js|woff2?|mp4|pdf)(\?|$)/i
];

/**
 * A Maps reference is not a publisher, but it is not noise either.
 *
 * When an answer points at a Maps listing for a competitor, the question is
 * being answered from business profiles rather than from articles. Nobody can
 * pitch a Maps listing, so it does not belong in the sources table, but it is
 * worth knowing about and is counted separately.
 */
export function isLocalListing(url) {
  return /^https?:\/\/(www\.)?google\.[a-z.]+\/(maps|searchviewer)/i.test(url);
}

export function isSourceUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (isGoogleGoto(u.href)) return false;
    if (NOT_A_SOURCE.some((d) => host === d || host.endsWith(`.${d}`))) return false;
    if (NOT_A_PAGE.some((re) => re.test(url))) return false;
    return true;
  } catch {
    return false;
  }
}

function urlsFromText(text) {
  const matches = text.match(/https?:\/\/[^\s)\]<>"']+/gi) || [];
  return matches.map((u) => u.replace(/[.,;:]+$/, ''));
}

export function domainOf(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** Engines append tracking params (?utm_source=openai). Strip them so the
 *  same page cited twice does not look like two different sources. */
function cleanUrl(url) {
  try {
    const u = new URL(url);
    for (const p of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'ref', 'source']) {
      u.searchParams.delete(p);
    }
    u.hash = '';
    return u.toString().replace(/\?$/, '');
  } catch {
    return url.split('#')[0];
  }
}

function dedupeCitations(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const url = cleanUrl(typeof item === 'string' ? item : item.url);
    const domain = domainOf(url);
    if (!domain) continue;
    // Our plumbing, image CDNs and search pages are not sources.
    // Preserve unresolved candidates for resolveAll and citationFacts.
    // Dropping them here would turn unknown evidence into a false zero.
    if (!isSourceUrl(url) && !isGoogleGoto(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ url, domain, position: out.length + 1, title: item.title || null, ...(isGoogleGoto(url) ? {resolutionStatus:'unresolved',originalUrl:url} : {}), metadata:typeof item==='object'?item:null });
  }
  return out;
}

/**
 * Ask one engine one prompt.
 * Returns { ok, text, citations: [{url, domain, position}], costUsd, model, error }
 */
/**
 * Errors worth trying again. Upstream search failures and rate limits are
 * transient; a rejected field or bad credentials will fail identically
 * however many times we ask, so those are not retried.
 */
export function isTransient(result) {
  const e = String(result?.error || '');
  if (result?.providerStatusCode===40205 || /40205|duplicate task limit/i.test(e)) return false;
  if ([40101, 40103, 50000].includes(result?.providerStatusCode)) return true;
  if (!e) return false;
  if (/Invalid Field|not authorized|40100|Unknown engine/i.test(e)) return false;
  /**
   * A rate limit is the most recoverable failure there is, and it was the one
   * we did not retry. Gemini returned rate_limit_exceeded on 260 consecutive
   * calls, every one recorded as a hard failure at full speed, and the
   * product then advised switching the engine off. Slowing down was the fix.
   */
  return /^(?:50000: )?Internal Error\.?$|Internal SE Server Error|Task In Queue|HTTP 5\d\d|HTTP 429|rate.?limit|Service Unavailable|timeout|ECONNRESET|fetch failed/i.test(
    e
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 700 tokens was too few.
 *
 * A category question often returns a long list or a table, and the brand
 * being measured is frequently near the bottom of it. A truncated answer
 * produces a confident "not named" from a fragment, which is a measurement
 * error reported as a finding. Tokens are cheap next to the cost of a wrong
 * answer, so the ceiling is now high enough that truncation is rare.
 */
/**
 * How long to wait before trying again.
 *
 * Linear backoff is too shallow for a rate limit: the second attempt lands
 * while the window is still closed and burns another failure. This doubles,
 * and adds jitter so a batch of parallel calls does not retry in lockstep and
 * recreate the spike that caused the limit.
 */
function backoffFor(engine, attempt) {
  const base = 1200 * 2 ** attempt;
  return Math.min(base, 15000) + Math.random() * 400;
}

/**
 * An engine that just rate limited us should not be hit again immediately by
 * the next question in the cycle. Held per engine, so one struggling provider
 * does not slow the others down.
 */
const coolUntil = new Map();

/** Rebuild parsed evidence from an already retained payload without buying another answer. */
export function answerFromPayload(engine,json) {
 const cfg=ENGINES[engine],task=json?.tasks?.[0];
 if(!cfg||!task||task.status_code!==20000)return null;
 let text='',citations=[],fanOut=[],noOverview=false;
 if(cfg.kind==='serp') {
  const items=task.result?.[0]?.items;
  if(!Array.isArray(items) || !items.length)return null;
  const block=cfg.mode==='ai_mode'?{items}:items.find(i=>i.type==='ai_overview');
  noOverview=cfg.mode!=='ai_mode'&&!block;
  text=googleAnswerText(block);citations=dedupeCitations([...collectUrls(block),...urlsFromText(text)]);
 } else {
  const structured=parseStructured(task.result);
  if(!structured)return null; // Unknown payload: do not invent a repair.
  text=structured.text;fanOut=structured.fanOut;
  citations=dedupeCitations(structured.annotations.length?structured.annotations:urlsFromText(text));
 }
 if(!text.trim()&&!noOverview)return null;
 return {ok:true,text,citations,fanOut,noOverview,costUsd:0,model:task.result?.[0]?.model_name||cfg.label,error:null,
  evidence:{version:1,method:cfg.kind==='serp'?'google-serp':'llm-api',citationCollection:'recorded',webSearchRequested:cfg.kind==='llm',
   webSearchUsed:typeof task.result?.[0]?.web_search==='boolean'?task.result[0].web_search:null,
   providerRequestId:task.id,annotations:annotationObjects(task.result),searchResults:(task.result||[]).flatMap(r=>r.search_results||[]),replayed:true}};
}
function providerTaskFailure(json, task, model) {
  const status = task || json;
  const code = status?.status_code;
  const message = status?.status_message || 'Provider task failed';
  return {ok:false, text:'', citations:[], fanOut:[], costUsd:Number(json?.cost || task?.cost || 0), model,
    providerStatusCode:code, error:code && code !== 20000 ? `${code}: ${message}` : 'Missing provider task'};
}
// The queued GET may repeat the task price. Recognise it once when a result
// arrives. The raw submission receipt retains the quoted price in the meantime.
function attemptCost(json, method, url, receipt) {
 const task=json?.tasks?.[0];
 if (url.includes('/serp/google/') && (task?.status_code??json?.status_code)===40101) return 0;
 if (url.endsWith('/task_post')) return 0;
 if (method==='GET') {
   if(task?.status_code!==20000 || task.id!==receipt.id) return 0;
   return Number(task.cost || json?.cost || receipt.cost || 0);
 }
 return Number(json?.cost ?? task?.cost ?? 0);
}
async function providerFetch(url, body, onAttempt, receipt=null) {
 const method=receipt?'GET':'POST';
 const id=randomUUID(),request=receipt?{url,method,receipt}:{url,body};
 await onAttempt?.({phase:'dispatch',id,request});
 let res,json;
 try {
  res=await fetch(url,{method,headers:{Authorization:authHeader(),'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(url.includes('/serp/google/organic/') ? 270000 : 150000)});
  const text=await res.text();
  try {json=JSON.parse(text);} catch {json={unparsed_body:text.slice(0,100000)};}
 } catch(err) {
  await onAttempt?.({phase:'response',id,error:String(err.message||err),httpStatus:res?.status});
  throw err;
 }
 await onAttempt?.({phase:'response',id,response:json,httpStatus:res.status,costUsd:attemptCost(json,method,url,receipt)});
 return {ok:res.ok,status:res.status,json:async()=>json};
}
export async function askEngine(options) {
 const attempts=[];
 const onAttempt=async event=>{if(event.phase==='response')attempts.push(event);await options.onAttempt?.(event);};
 const answer=await askEngineAttempt({...options,onAttempt});
 const last=attempts.at(-1),result=last?.response?.tasks?.[0]?.result;
 return {...answer,costUsd:attempts.length?attempts.reduce((n,a)=>n+(a.costUsd||0),0):answer.costUsd,
  evidence:{version:1,method:ENGINES[options.engine]?.kind==='serp'?'google-serp':'llm-api',webSearchRequested:ENGINES[options.engine]?.kind==='llm',
   webSearchUsed:Array.isArray(result)&&typeof result[0]?.web_search==='boolean'?result[0].web_search:null,
   ...(answer.queuePending?{queuePending:true}:{}),
   citationCollection:attempts.length&&answer.ok?'recorded':'unavailable',
   providerRequestId:last?.response?.tasks?.[0]?.id||null,attemptCount:attempts.length,
   annotations:annotationObjects(result),searchResults:(Array.isArray(result)?result:[]).flatMap(r=>r.search_results||[])}};
}
function annotationObjects(result) {
 const out=[];
 function walk(node){if(!node||typeof node!=='object')return;if(Array.isArray(node)){node.forEach(walk);return;}
  for(const [k,v] of Object.entries(node)){if(k==='annotations'&&Array.isArray(v))out.push(...v);else walk(v);}}
 walk(result);return out;
}
// Use one request builder for both dispatch and exact comparisons against archived receipts.
export function llmRequest(engine,prompt,market,modelName,maxTokens) {
  const cfg=ENGINES[engine];
  if(cfg?.kind!=='llm'||!modelName)return null;
  const payload = {
    user_prompt: prompt.slice(0, 500),
    model_name: modelName,
    max_output_tokens: maxTokens,
    temperature: 0.3,
    web_search: true
  };
  if (cfg.supportsCountry !== false) payload.web_search_country_iso_code = market;
  return {url:BASE+'/ai_optimization/'+cfg.path+'/llm_responses/live',body:[payload]};
}
function safeToRepeat(json){
  const task=json?.tasks?.[0];
  return !(Number(json?.cost)>0 || Number(task?.cost)>0 || task?.status_code===20000 ||
    [20100,40601,40602,40205].includes(task?.status_code??json?.status_code));
}
async function askEngineAttempt({ engine, prompt, market = 'AE', locationName = null, model = null, maxTokens = 2000, attempt = 0, onAttempt, googleReceipt }) {
  const cool = coolUntil.get(engine) || 0;
  if (cool > Date.now()) await sleep(cool - Date.now());
  const cfg = ENGINES[engine];
  if (!cfg) return { ok: false, text: '', citations: [], fanOut: [], costUsd: 0, error: `Unknown engine ${engine}` };

  if (MOCK) {
    // A real cycle takes minutes; mock returns instantly, which makes the
    // progress UI impossible to see or test. MOCK_DELAY_MS puts the wait back.
    const delay = Number(process.env.MOCK_DELAY_MS || 0);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    return mockAnswer({ engine, prompt, model: cfg.model || cfg.label });
  }

  if (cfg.kind === 'serp') {
    const first = await askGoogle({ cfg, prompt, market, locationName, onAttempt, googleReceipt });
    if (first.queued || first.stopRetry || first.costUsd>0 || !isTransient(first) || attempt >= RETRIES) return first;
    // Google-side failures clear more slowly than an LLM hiccup, so back off
    // further rather than hammering the same second.
    await sleep(backoffFor(engine, attempt));
    return askEngineAttempt({ engine, prompt, market, locationName, model, maxTokens, attempt: attempt + 1, onAttempt });
  }

  // Only send fields this endpoint accepts. Anything extra is rejected
  // outright rather than ignored, which is how a whole engine silently
  // produced zero answers for a full cycle.
  const modelName = await resolveModel(engine, cfg, model);

  const {url,body} = llmRequest(engine,prompt,market,modelName,maxTokens);
  const retry = async () => {
    await sleep(backoffFor(engine, attempt));
    return askEngineAttempt({ engine, prompt, market, locationName, model, maxTokens, attempt: attempt + 1, onAttempt });
  };

  try {
    const res = await providerFetch(url, body, onAttempt);
    const json = await res.json();

    if (!res.ok) {
      const httpFail = { ok: false, text: '', citations: [], fanOut: [], costUsd: 0, model: cfg.label, error: `HTTP ${res.status}` };
      return safeToRepeat(json) && isTransient(httpFail) && attempt < RETRIES ? retry() : httpFail;
    }

    const taskData = json?.tasks?.[0];
    if (taskData?.status_code !== 20000) {
      const taskFail = providerTaskFailure(json, taskData, cfg.label);
      // A rate limit is about pace, not this particular question, so the
      // whole engine waits rather than only this call.
      if (/rate.?limit/i.test(taskFail.error || '')) {
        coolUntil.set(engine, Date.now() + Math.min(3000 * 2 ** attempt, 20000));
      }
      return safeToRepeat(json) && isTransient(taskFail) && attempt < RETRIES ? retry() : taskFail;
    }

    const structured = parseStructured(taskData.result);
    let text;
    let citationSource;
    let fanOut = [];

    if (structured) {
      text = structured.text;
      fanOut = structured.fanOut;
      // Annotations are authoritative. Fall back to a text scan only if there are none.
      citationSource = structured.annotations.length ? structured.annotations : urlsFromText(text);
    } else {
      text = collectText(taskData.result).join('\n\n').trim();
      citationSource = [...collectUrls(taskData.result), ...urlsFromText(text)];
    }

    return {
      ok: text.trim().length > 0,
      text,
      citations: dedupeCitations(citationSource),
      fanOut,
      costUsd: Number(json?.cost ?? taskData?.cost ?? 0),
      model: taskData?.result?.[0]?.model_name || modelName,
      error: text.trim().length ? null : 'Empty response'
    };
  } catch (err) {
    if(err.persistence)throw err;
    const failure = { ok: false, text: '', citations: [], fanOut: [], costUsd: 0, model: cfg.label, error: String(err.message || err) };
    // A dropped connection after POST leaves the provider charge unknown.
    // Keep the attempt for explicit recovery instead of resubmitting blindly.
    return failure;
  }
}

/**
 * Google's own AI surfaces come through the SERP API rather than the LLM
 * endpoints, so they need their own request and parse.
 *
 * An AI Overview that does not appear is a legitimate result, not a failure:
 * Google only shows one for some queries. We return ok with a flag so the
 * cycle records the absence rather than logging an error.
 */
const pendingGoogleCodes = new Set([20100, 40601, 40602]);
const googleTaskId = /^[a-zA-Z0-9-]{1,80}$/;
const googleSurfaces = { ai_overview: 'organic', ai_mode: 'ai_mode' };

// Attempts arrive newest first, including requests interrupted before a reply.
export function recoverGoogleReceipt(engine, attempts) {
  const surface = googleSurfaces[engine];
  if (!surface) return null;
  const base = BASE + '/serp/google/' + surface;
  for (const attempt of attempts) {
    const url = attempt.request?.url;
    const task = attempt.response?.tasks?.[0];
    if (url === base + '/task_post') {
      if (task?.status_code !== 20100 || !googleTaskId.test(task.id || '')) return null;
      return { id: task.id, cost: Number(task.cost ?? attempt.response.cost ?? 0) };
    }

    const receipt = attempt.request?.receipt;
    if (!receipt || !googleTaskId.test(receipt.id || '')) continue;
    const expected = base + '/task_get/advanced/' + receipt.id;
    if (url !== expected && url !== expected + '?resolve_goto_urls=true') continue;
    // An expired or terminal task can be replaced during an explicitly
    // requested recovery. Transport errors can reuse the existing ID.
    const code = task?.id === receipt.id ? task.status_code : null;
    if (code && !pendingGoogleCodes.has(code) && code !== 50000) return null;
    return receipt;
  }
  return null;
}

async function queuedGoogleResult(base, body, onAttempt, receipt) {
  if (!receipt) {
    const submitted = await providerFetch(base + '/task_post', [{ ...body[0], priority: 2 }], onAttempt);
    const json = await submitted.json();
    const task = json?.tasks?.[0];
    if (!submitted.ok) return { error: 'HTTP ' + submitted.status };
    if (task?.status_code !== 20100) return { error: providerTaskFailure(json, task, null).error };
    if (!googleTaskId.test(task.id || '')) return { error: 'Missing Google queue task ID' };
    receipt = { id: task.id, cost: Number(task.cost ?? json.cost ?? 0) };
  }

  // A later recovery polls this same ID if the queue outlasts this worker.
  const resultUrl = base + '/task_get/advanced/' + receipt.id + '?resolve_goto_urls=true';
  for (const waitMs of [0, 10000, 20000, 30000, 45000, 60000, 60000, 60000, 60000]) {
    if (waitMs) await sleep(waitMs);
    let response;
    try {
      response = await providerFetch(resultUrl, undefined, onAttempt, receipt);
    } catch (err) {
      if (err.persistence) throw err;
      continue;
    }
    if (response.status === 429 || response.status >= 500) continue;
    if (!response.ok) return { error: 'HTTP ' + response.status };
    const json = await response.json();
    const task = json?.tasks?.[0];
    if (task && task.id !== receipt.id) return { error: 'Google returned a different queue task ID' };
    const code = task?.status_code ?? json?.status_code;
    if (pendingGoogleCodes.has(code) || code === 50000) continue;
    return { json };
  }
  return { pending: true, error: 'Google has not returned the queued result yet.' };
}

async function askGoogle({ cfg, prompt, market, locationName = null, onAttempt, googleReceipt }) {
  const isMode = cfg.mode === 'ai_mode';
  const base = BASE+'/serp/google/'+(isMode?'ai_mode':'organic');

  /**
   * load_async_ai_overview asks DataForSEO to fetch the overview in a second
   * request. Turning it off stopped "Internal SE Server Error", but it also
   * stopped the overview arriving at all: a study run returned 0 usable
   * AI Overview answers from 31 prompts, which read as absence when it was
   * really a gap in the measurement.
   *
   * So it is on by default now, and the errors it brings are visible in the
   * failure report rather than hidden as silent zeros. Set
   * AI_OVERVIEW_ASYNC=false to go back to the quiet-but-empty behaviour.
   */
  const wantAsync = String(process.env.AI_OVERVIEW_ASYNC ?? 'true').toLowerCase() !== 'false';

  let locale;
  try { locale = googleLocale(prompt, market, locationName, LOCATIONS); }
  catch (err) { return {ok:false,text:'',citations:[],fanOut:[],costUsd:0,model:cfg.label,error:err.message}; }
  const body = [
    {
      keyword: prompt.slice(0, 700),
      /**
       * A city when the project set one, the country otherwise. Only the
       * Google surfaces can be placed this precisely: the LLM Responses
       * endpoints take a country code at most, and two of them reject even
       * that, which is why the setup screen says so rather than implying
       * the city applies everywhere.
       */
      ...locale,
      device: 'desktop',
      resolve_goto_urls: true, // inherited by priority-2 task_post on both Google surfaces
      ...(isMode ? {} : { depth: 10, ...(wantAsync ? { load_async_ai_overview: true } : {}) })
    }
  ];

  const failure={ok:false,text:'',citations:[],fanOut:[],costUsd:0,model:cfg.label};
  let queued=Boolean(googleReceipt);
  try {
    let json;
    if(!queued) {
      const res=await providerFetch(base+'/live/advanced',body,onAttempt);
      json=await res.json();
      if(!res.ok)return {...failure,stopRetry:!safeToRepeat(json),error:'HTTP '+res.status};
      queued=(json?.tasks?.[0]?.status_code??json?.status_code)===40101;
    }
    if(queued) {
      const result=await queuedGoogleResult(base,body,onAttempt,googleReceipt);
      if(result.error)return {...failure,queued:true,queuePending:Boolean(result.pending),error:result.error};
      json=result.json;
    }
    const task=json?.tasks?.[0];
    if(task?.status_code!==20000)return {...providerTaskFailure(json,task,cfg.label),stopRetry:!safeToRepeat(json),queued};
    const items = task.result?.[0]?.items;
    if (!Array.isArray(items) || !items.length) {
      return {ok:false, text:'', citations:[], fanOut:[], costUsd:Number(json?.cost || 0), model:cfg.label, error:'Google search result items were missing'};
    }
    // AI Mode returns its answer as the result; organic search nests the
    // overview inside an ai_overview item alongside the blue links.
    const block = isMode
      ? { items }
      : items.find((i) => i.type === 'ai_overview') || null;

    if (!isMode && !block) {
      // A real finding: Google shows no AI Overview for this query. Distinct
      // from a request that failed, and it must not be scored as a developer
      // being absent from an answer that never existed.
      return {
        ok: true, absent: true, noOverview: true, text: '', citations: [], fanOut: [],
        costUsd: Number(json?.cost || 0), model: cfg.label,
        error: null
      };
    }

    const text = googleAnswerText(block);
    const urls = [...collectUrls(block), ...urlsFromText(text)];

    return {
      ok: text.trim().length > 0,
      absent: text.length === 0,
      text,
      citations: dedupeCitations(urls),
      fanOut: [],
      costUsd: Number(json?.cost ?? task?.cost ?? 0),
      model: cfg.label,
      error: text.length ? null : 'No AI answer returned for this query'
    };
  } catch (err) {
    if(err.persistence)throw err;
    return {...failure,queued,stopRetry:true,error:String(err.message||err)};
  }
}

/* ------------------------------------------------------------------ */
/* Mock mode: run the whole product end to end without spending money. */
/* ------------------------------------------------------------------ */

const MOCK_BRANDS = [
  'Sandstorm Digital',
  'Impression',
  'Rise at Seven',
  'Builtvisible',
  'Aira',
  'Blue Array'
];

const MOCK_SOURCES = [
  'https://clutch.co/uk/agencies/digital-marketing',
  'https://www.reddit.com/r/bigseo/comments/best-uk-agencies',
  'https://www.designrush.com/agency/digital-marketing/uk',
  'https://searchengineland.com/agency-selection-guide',
  'https://uk.trustpilot.com/categories/marketing_agency',
  'https://www.sortlist.co.uk/digital-marketing'
];

function seededRandom(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Crude stand-in for the searches an engine would run. Live data is far better. */
function mockFanOut(prompt) {
  const words = prompt
    .toLowerCase()
    .replace(/[?.,!]/g, '')
    .split(' ')
    .filter((w) => w.length > 3 && !['what', 'which', 'best', 'should', 'would', 'there', 'about'].includes(w));
  return `best ${words.slice(0, 4).join(' ')} 2026`;
}

function mockAnswer({ engine, prompt, model }) {
  const rand = seededRandom(`${engine}:${prompt}:${Date.now() % 100000}`);
  const picked = MOCK_BRANDS.filter(() => rand() > 0.45).slice(0, 4);
  if (picked.length === 0) picked.push(MOCK_BRANDS[1]);

  const lines = picked.map(
    (b, i) => `${i + 1}. ${b} is often recommended here. They focus on measurable organic growth and publish case studies covering this exact area.`
  );
  const text = `Here are some options worth considering.\n\n${lines.join('\n')}\n\nIt is worth comparing scope and reporting before committing.`;

  const sourceCount = 2 + Math.floor(rand() * 3);
  const urls = MOCK_SOURCES.slice(0, sourceCount);
  if (picked.includes('Sandstorm Digital') && rand() > 0.6) {
    urls.push('https://example.com/services');
  }

  return {
    ok: true,
    text,
    citations: dedupeCitations(urls),
    fanOut: [mockFanOut(prompt)],
    costUsd: 0,
    model: `${model} (mock)`,
    error: null
  };
}

/**
 * Real AI search volume, instead of a model's guess at it.
 *
 * Question volume has been estimated by asking a language model for a number
 * between 0 and 5000, and that estimate drives the priority ordering of every
 * recommendation. DataForSEO measures the actual figure. Replacing a guess
 * that ranks the work with a measurement is the single cheapest accuracy
 * improvement available to this product.
 *
 * Live method only, and priced per keyword, so callers should batch.
 */
export async function aiKeywordVolume(keywords, { market = 'AE', language = 'en' } = {}) {
  const list = [...new Set(keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean))].slice(0, 1000);
  if (!list.length) return new Map();

  if (MOCK) {
    // Deterministic in mock mode, so tests and demos do not drift.
    return new Map(list.map((k) => [k, { volume: 100 + (k.length * 37) % 900, source: 'mock' }]));
  }

  const body = [
    {
      keywords: list,
      location_name: LOCATIONS[market] || LOCATIONS.AE,
      language_code: language
    }
  ];

  const res = await fetch(`${BASE}/ai_optimization/ai_keyword_data/keywords_search_volume/live`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) throw new Error(`AI keyword data failed: ${res.status}`);

  const json = await res.json();
  const task = json.tasks?.[0];
  if (task?.status_code !== 20000) {
    throw new Error(task?.status_message || 'AI keyword data returned no result');
  }

  const out = new Map();
  for (const item of task.result?.[0]?.items || []) {
    const key = String(item.keyword || '').toLowerCase();
    if (!key) continue;
    out.set(key, {
      // Named for what it is. An absent figure is not zero demand, it is a
      // keyword the corpus has not seen enough of to report.
      volume: Number.isFinite(item.ai_search_volume) ? item.ai_search_volume : null,
      source: 'dataforseo'
    });
  }

  return out;
}

/** Free capability lookup. A recovery must never silently substitute models. */
export async function validateRecoveryModels(settings, lookup=listModels) {
 const capabilities=[];
 for(const engine of settings.engines) {
  const cfg=ENGINES[engine];if(!cfg)throw Error(`The original engine ${engine} is no longer supported. A new baseline is required.`);
  if(cfg.kind!=='llm'){capabilities.push({engine,method:'google-serp'});continue;}
  const model=settings.models?.[engine];if(!model)throw Error(`The original ${engine} model was not recorded. A new baseline is required.`);
  let list;try{list=await lookup(engine);}catch(error){throw Error(`Cannot verify the original ${engine} model availability: ${error.message}. No checks were requested. Try again later.`);}
  const found=list.find(m=>m.model_name===model);
  if(!found)throw Error(`Original ${engine} model ${model} is not in the provider's available model list. A new baseline is required; it will not be substituted silently.`);
  if(found.web_search_supported===false)throw Error(`Original ${engine} model ${model} does not currently support the recorded web-search request. Agree a new baseline before collecting.`);
  capabilities.push({engine,model,webSearchSupported:found.web_search_supported??null});
 }
 return capabilities;
}
