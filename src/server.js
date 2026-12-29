import {nonGotoSql,sourceCountSql} from './lib/citation-policy.js';
import {mountResearch} from './research/routes.js';
import {reviewedEntityNames} from './lib/entity-names.js';
import {measurementRows,measurementStatus,projectMeasurementState} from './lib/measurement-state.js';
import {projectForSample, configuredRunScope, runScopeProblem} from './lib/run-scope.js';
import {previewActions} from './lib/action-preview.js';
import {mountQuickStart, quickStartMutationAllowed} from './lib/quick-start.js';
import {mountContentWorkflow} from './lib/content-workflow.js';
import { createGa4Refresh } from './lib/ga4-refresh.js';
import { measurementLocation } from './lib/measurement-location.js';
import { estimateEngineCosts } from './lib/measurement-cost.js';
import {demoMilestone} from './lib/demo-funnel.js';
import {selectedDemoQuestions} from './lib/demo-setup.js';
import { reportNotePreview } from './lib/report-note.js';
import { validateDecision, decisionReportText } from './lib/recommendation-decision.js';
import { competitorCandidates, domainKey, retrospective, reviewSample } from './lib/competitor-review.js';
import { comparableHistorySql } from './lib/history-query.js';
import { comparableSettings } from './lib/measurement-batches.js';
import { hasAnswerText, measuredQuestionRates, unmeasuredReason, possibleTruncation, NO_OVERVIEW } from './lib/answer-quality.js';
import 'dotenv/config';
import express from 'express';
import cookieSession from 'cookie-session';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { many, one, query, pool } from './db/index.js';
import { runCycleForProject } from './jobs/runCycle.js';
import { buildRecommendations, persistRecommendations } from './lib/recommend.js';
import {
  syncGa4, authUrl, exchangeCode, storeConnection, disconnect as ga4Disconnect,
  listProperties, oauthConfigured
} from './lib/ga4.js';
import { signState, readState } from './lib/tokens.js';
import { reviseQuestion } from './lib/question-revisions.js';
import { generatePrompts, baselineCoverage } from './lib/prompts.js';
import { reviewQuestionItems, importQuestionItems, setSelectedQuestionStatus } from './lib/question-import.js';
import { discoverSite } from './lib/discover.js';
import { PLANS, PLAN_ORDER, planFor } from './lib/plans.js';
import { proposeQuestions, runDemo, checkLimits, hashIp, DEMO_CONFIG } from './lib/demo.js';
import { teardown, attachSourceReviews } from './lib/teardown.js';
import { notifyQuestionPreparationFailure, notifyTrial, notifySignup, notifyPaid, notifyFeedback, notifyAssignment, looksLikeEmail, emailConfigured } from './lib/notify.js';
import { listSites as listGscSites, candidates as gscCandidates, importQuestions, refreshSearchEvidence } from './lib/gsc.js';
import { landscape, PLATFORMS, mentionsConfigured } from './lib/mentions.js';
import {
  stripeEnabled, getStripe, getEntitlements, checkCanAddSite, checkCanAddQuestions,
  createCheckoutSession, createPortalSession, handleWebhook, budgetForCycle, engineCosts, verifiedEnough
} from './lib/billing.js';
import { MOCK, ENGINES, ENGINE_IDS, LOCATIONS } from './lib/dataforseo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const ga4Refresh = createGa4Refresh({ pool, sync: syncGa4, globalToken: Boolean(process.env.GOOGLE_REFRESH_TOKEN) });

app.set('trust proxy', 1);
// Stripe signs the raw body, so this route is mounted before the JSON parser.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripeEnabled) return res.status(503).json({ error: 'Billing is not configured' });
  try {
    const s = await getStripe();
    const event = s.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
    await handleWebhook(event);
    res.json({ received: true });
  } catch (err) {
    console.error('stripe webhook rejected:', err.message);
    res.status(400).json({ error: `Webhook error: ${err.message}` });
  }
});

/**
 * Send every old hostname to the canonical one.
 *
 * Without this, an old subdomain that still resolves keeps serving the site,
 * and because every internal link is relative you stay on it forever. That
 * also splits your search indexing across two hostnames.
 *
 * Only page requests are redirected. API routes are left alone so a
 * webhook still registered against an old URL keeps working rather than
 * failing on a redirected POST.
 */
const CANONICAL_HOST = (process.env.CANONICAL_HOST || '').trim().toLowerCase();

app.use((req, res, next) => {
  if (!CANONICAL_HOST) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path === '/healthz' || req.path.startsWith('/api/')) return next();

  const host = (req.hostname || '').toLowerCase();
  if (!host || host === CANONICAL_HOST) return next();
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')) return next();

  return res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`);
});

app.use(express.json({ limit: '1mb' }));
app.use(
  cookieSession({
    name: 'cited',
    keys: [process.env.SESSION_SECRET || 'change-me-in-env'],
    maxAge: 30 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  })
);

const publicDir = path.join(__dirname, 'public');
const STARTED_AT = new Date().toISOString();

// Country codes read badly inside a generated question, so name the market.
const MARKET_NAMES = {
  AE: 'the UAE', SA: 'Saudi Arabia', QA: 'Qatar', KW: 'Kuwait', BH: 'Bahrain', OM: 'Oman',
  EG: 'Egypt', GB: 'the UK', US: 'the United States', IN: 'India', DE: 'Germany',
  FR: 'France', ES: 'Spain', IT: 'Italy', NL: 'the Netherlands', CA: 'Canada',
  AU: 'Australia', IE: 'Ireland', ZA: 'South Africa', SG: 'Singapore'
};

/**
 * Is Search Console usable on this project, and under whose authorisation?
 *
 * Search Console got its own credential columns so that connecting it would
 * stop replacing the Analytics one. accessTokenFor in lib/gsc.js was updated
 * to try the Search Console token first and fall back to the Analytics one,
 * but the routes that decide whether to OFFER Search Console kept checking
 * ga4_refresh_token alone. So a project with only a Search Console token was
 * told it was not connected, however many times it connected.
 *
 * The precedence here has to stay identical to accessTokenFor, or the app
 * will again disagree with itself about whether a connection exists.
 */
function gscAuth(project) {
  const own = Boolean(project?.gsc_refresh_token);
  const shared = Boolean(project?.ga4_refresh_token);
  const env = Boolean(process.env.GOOGLE_REFRESH_TOKEN);
  return {
    connected: own || shared || env,
    own,
    // Say which account is in play. The whole point of separating them is
    // that they are routinely different people.
    email: (own ? project.gsc_account_email : project.ga4_account_email) || null,
    via: own ? 'search-console' : shared ? 'analytics' : env ? 'server' : null
  };
}

/** Express 4 does not catch rejected promises, so an unhandled DB error
 *  would otherwise take the whole process down. Wrap every async handler. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function requireAuth(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ error: 'Sign in to continue' });
  next();
}

/**
 * Admin access is the internal flag, not an email address.
 *
 * Matching on a string means anyone who changes their address to it gets in,
 * and it scatters a hardcoded identity through the codebase. The flag is
 * already how we lift billing ceilings, so it is the same idea of trust.
 */
async function requireAdmin(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ error: 'Sign in to continue' });
  const row = await one('SELECT internal FROM orgs WHERE id = $1', [req.session.orgId]).catch(() => null);
  if (!row?.internal) return res.status(404).end();
  next();
}

async function assertProject(req, res) {
  const project = await one('SELECT * FROM projects WHERE id = $1 AND org_id = $2', [
    Number(req.params.id),
    req.session.orgId
  ]);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  return project;
}

app.use('/api',wrap(async(req,res,next)=>{
  if (!req.session?.orgId || !['POST','PATCH','DELETE'].includes(req.method) || quickStartMutationAllowed(req.method,req.path)) return next();
  const e=await getEntitlements(req.session.orgId);
  if(e.quickStart.enabled && !e.advanced)return res.status(402).json({error:'Upgrade for ongoing monitoring and advanced tools. Your Quick Start report and evidence remain available.',upgrade:true});
  next();
}));
// Detailed report exports and review notes are paid for the new free preview cohort.
app.use('/api',wrap(async(req,res,next)=>{
 if(req.method!=='GET'||!req.session?.orgId||!(/^\/projects\/\d+\/report(?:\/|$)/.test(req.path)||/^\/recommendations\/\d+\/report-note-preview$/.test(req.path)))return next();
 if((await getEntitlements(req.session.orgId)).actionPreview)return res.status(402).json({error:'Upgrade for the detailed action plan. Your free Quick Start report remains available.',upgrade:true});
 next();
}));
mountQuickStart(app,{requireAuth,assertProject,getEntitlements,query,one,many,pool,getCycleStatus:id=>cycles.get(id)});
mountContentWorkflow(app,{requireAuth,assertProject});

/* ---------------- auth ---------------- */

/** The address a link should point back to, whatever it is deployed as. */
const siteUrl = (req) => `${req.protocol}://${req.get('host')}`;

app.post('/api/register', wrap(async (req, res) => {
  const { email, password, orgName } = req.body || {};
  if (!email || !password || password.length < 8) {
    return res.status(400).json({ error: 'Enter an email and a password of at least 8 characters' });
  }

  const address = String(email).toLowerCase().trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
    return res.status(400).json({ error: 'That does not look like an email address' });
  }

  const { recentSignups, recordSignup, issueToken, sendVerification } = await import('./lib/auth-email.js');

  /**
   * Every free account carries an answer-check allowance that costs money at
   * the provider, so unlimited signups from one source is an open tab.
   */
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  if (ip && (await recentSignups(ip)) >= 5) {
    return res.status(429).json({
      error: 'That is several accounts from one place today. If you need another, email omar@sandstormdigital.com and we will set it up.'
    });
  }

  const existing = await one('SELECT id FROM users WHERE email = $1', [address]);
  if (existing) return res.status(409).json({ error: 'That email is already registered' });

  const org = await one('INSERT INTO orgs (name,quick_start_enabled) VALUES ($1,true) RETURNING id', [orgName || address.split('@')[1]]);
  const hash = await bcrypt.hash(password, 10);
  const user = await one(
    "INSERT INTO users (org_id, email, password_hash, product_tour_status) VALUES ($1,$2,$3,'pending') RETURNING id, org_id",
    [org.id, address, hash]
  );

  await recordSignup(ip, address);

  // Signed in immediately: someone should be able to look around before
  // proving anything. What they cannot do is spend money, which is enforced
  // where the money is spent rather than here.
  req.session.userId = user.id;
  req.session.orgId = user.org_id;

  const token = await issueToken(user.id, 'verify');
  sendVerification(address, `${siteUrl(req)}/verify?t=${encodeURIComponent(token)}`);

  await demoMilestone(req,'registered');
  notifySignup({email:address,org:orgName});
  res.json({ ok: true, verificationSent: true });
}));

/* ---------------- email verification ---------------- */

app.get('/verify', wrap(async (req, res) => {
  const { consumeToken } = await import('./lib/auth-email.js');
  const row = await consumeToken(String(req.query.t || ''), 'verify');

  if (!row) {
    return res
      .status(400)
      .send(authPage('That link has expired', 'Verification links last two days. Sign in and we will send a new one.'));
  }

  await query('UPDATE users SET email_verified_at = now() WHERE id = $1', [row.user_id]);
  res.send(authPage('Email confirmed', `${row.email} is confirmed. You can run cycles now.`, '/app'));
}));

app.post('/api/verify/resend', requireAuth, wrap(async (req, res) => {
  const user = await one('SELECT id, email, email_verified_at FROM users WHERE id = $1', [req.session.userId]);
  if (!user) return res.status(404).json({ error: 'Not found' });
  if (user.email_verified_at) return res.json({ ok: true, alreadyVerified: true });

  const { issueToken, sendVerification } = await import('./lib/auth-email.js');
  const token = await issueToken(user.id, 'verify');
  sendVerification(user.email, `${siteUrl(req)}/verify?t=${encodeURIComponent(token)}`);
  res.json({ ok: true });
}));

/* ---------------- password reset ---------------- */

let resetMailUnavailableUntil = 0;
app.post('/api/password/forgot', wrap(async (req, res) => {
  const address = String(req.body?.email || '').toLowerCase().trim();
  const user = await one('SELECT id, email FROM users WHERE email = $1', [address]);

  // Always the same answer. Telling a stranger which addresses have accounts
  // is a small leak that costs nothing to avoid.
  if (user) {
    const { issueToken, sendReset } = await import('./lib/auth-email.js');
    const token = await issueToken(user.id, 'reset');
    const link = `${siteUrl(req)}/reset?t=${encodeURIComponent(token)}`;
    if (await sendReset(user.email, link)) resetMailUnavailableUntil = 0;
    else resetMailUnavailableUntil = Date.now() + 60_000;
  }

  if (Date.now() < resetMailUnavailableUntil) {
    return res.status(503).json({ error: 'Reset email delivery is having trouble. Try again in a minute. An earlier link can still work for one hour.' });
  }
  res.json({ ok: true, sent: true });
}));

app.get('/reset', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'reset.html'));
});

app.post('/api/password/reset', wrap(async (req, res) => {
  const password = String(req.body?.password || '');
  if (password.length < 8) return res.status(400).json({ error: 'Use at least 8 characters' });

  const { changePasswordWithToken } = await import('./lib/auth-email.js');
  if (!await changePasswordWithToken(String(req.body?.token || ''), password)) {
    return res.status(400).json({ error: 'This link has expired or a password reset has already been completed. Request a new link below.' });
  }
  res.json({ ok: true });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const user = await one('SELECT * FROM users WHERE email = $1', [String(email || '').toLowerCase()]);
  if (!user || !(await bcrypt.compare(String(password || ''), user.password_hash))) {
    return res.status(401).json({ error: 'That email and password do not match' });
  }
  req.session.userId = user.id;
  req.session.orgId = user.org_id;
  res.json({ ok: true });
}));

/** A small standalone page for the links people arrive on from email. */
function authPage(title, message, href = '/login') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} | Cited</title>
<link rel="stylesheet" href="/landing.css" />
<style>
  body { display: grid; place-items: center; min-height: 100vh; margin: 0; text-align: center; }
  .box { max-width: 420px; padding: 40px 28px; }
  h1 { font-family: var(--serif); font-weight: 400; font-size: 30px; margin: 0 0 12px; }
  p { color: var(--sand-2); line-height: 1.6; }
  .btn { display: inline-block; margin-top: 20px; }
</style></head>
<body class="tasks-page"><div class="box">
  <h1>${title}</h1><p>${message}</p>
  <a class="btn" href="${href}">Continue</a>
</div></body></html>`;
}

app.post('/api/logout', (req, res) => {
  req.session = null;
  res.json({ ok: true });
});

app.get('/api/me', wrap(async (req, res) => {
  if (!req.session?.userId) return res.json({ signedIn: false, mock: MOCK });
  const user = await one('SELECT id, email, email_verified_at, created_at, product_tour_status FROM users WHERE id = $1', [req.session.userId]);
  const org = await one('SELECT internal FROM orgs WHERE id = $1', [req.session.orgId]).catch(() => null);

  res.json({
    signedIn: true,
    mock: MOCK,
    email: user?.email || null,
    userId: user?.id || null,
    productTourStatus: user?.product_tour_status || 'not_required',
    // Drives whether the admin link is shown at all. The route enforces this
    // independently; this only decides what is offered.
    admin: Boolean(org?.internal),
    // Accounts predating verification are treated as confirmed rather than
    // being nagged about a step that did not exist when they signed up.
    emailVerified: Boolean(user?.email_verified_at) || (user && new Date(user.created_at) < new Date('2026-08-21'))
  });
}));

/* ---------------- data ---------------- */

app.post('/api/product-tour', requireAuth, wrap(async (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({error:'Send a JSON request.'});
  const status = req.body?.status;
  if (!['skipped','completed'].includes(status)) return res.status(400).json({error:'Choose a valid tour status.'});
  await query('UPDATE users SET product_tour_status=$1 WHERE id=$2', [status, req.session.userId]);
  res.json({ok:true});
}));

app.get('/api/projects', requireAuth, wrap(async (req, res) => {
  const rows = await many(
    'SELECT id, name, domain, brand_name, quick_start FROM projects WHERE org_id = $1 ORDER BY id',
    [req.session.orgId]
  );
  res.json(rows);
}));

app.get('/api/projects/:id/overview', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const cycleRow = await one(`SELECT b.cycle_date AS d,
      CASE WHEN NOT b.legacy THEN b.settings->'engines' END AS engines,
      CASE WHEN NOT b.legacy AND jsonb_typeof(b.collection_plan)='array' THEN
        (SELECT COALESCE(jsonb_object_agg(counts.engine,counts.n),'{}'::jsonb)
         FROM (SELECT item->>'engine' AS engine,COUNT(*)::int AS n
               FROM jsonb_array_elements(b.collection_plan) item
               WHERE item->>'engine' IS NOT NULL GROUP BY 1) counts)
      END AS planned
    FROM published_measurements b WHERE b.project_id=$1
    ORDER BY b.cycle_date DESC LIMIT 1`, [project.id]);
  const cycle = cycleRow?.d;
  const measurementState=await projectMeasurementState(pool,project);
  if (!cycle) return res.json({ project, measurementState, cycle: null, engines: [], visibility: null, competitors: [] });

  const own = await one(
    `SELECT COUNT(*)::int AS runs, SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::int AS hits,
            AVG(m.ordinal)::float AS avg_ordinal
     FROM reporting_runs r JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
     WHERE r.project_id = $1 AND r.cycle_date = $2 AND r.ok`,
    [project.id, cycle]
  );

  const engines = await many(
    `SELECT r.engine, COUNT(*)::int AS runs, SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::int AS hits
     FROM reporting_runs r JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
     WHERE r.project_id = $1 AND r.cycle_date = $2 AND r.ok
     GROUP BY r.engine ORDER BY r.engine`,
    [project.id, cycle]
  );

  const engineChecks = await many(
    `SELECT r.engine, COUNT(*)::int AS attempted,
       COUNT(*) FILTER (WHERE NOT r.ok AND (r.citation_evidence->>'queuePending') IS DISTINCT FROM 'true')::int AS failed,
       COUNT(*) FILTER (WHERE NOT r.ok AND r.citation_evidence->>'queuePending'='true')::int AS "queuePending",
       COUNT(*) FILTER (WHERE r.ok AND r.engine='ai_overview' AND (r.no_overview OR r.error=$3))::int AS "noOverview",
       COUNT(*) FILTER (WHERE r.ok AND NOT EXISTS (
         SELECT 1 FROM mentions m JOIN entities e ON e.id=m.entity_id
         WHERE m.run_id=r.id AND e.kind='owned'))::int AS unmeasured
     FROM reporting_runs r WHERE r.project_id=$1 AND r.cycle_date=$2 GROUP BY r.engine`,
    [project.id,cycle,NO_OVERVIEW]
  );

  const competitors = await many(
    `SELECT e.name, e.kind, COUNT(*)::int AS runs, SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::int AS hits
     FROM reporting_runs r JOIN mentions m ON m.run_id = r.id JOIN entities e ON e.id = m.entity_id
     WHERE r.project_id = $1 AND r.cycle_date = $2 AND r.ok
     GROUP BY e.id ORDER BY hits DESC`,
    [project.id, cycle]
  );

  const history = await many(
    `SELECT r.cycle_date, SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate
     FROM reporting_runs r JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
     WHERE r.project_id = $1 AND r.ok
     GROUP BY r.cycle_date ORDER BY r.cycle_date`,
    [project.id]
  );

  const spend = await one(
    'SELECT COALESCE(SUM(cost_usd),0)::float AS total FROM reporting_runs WHERE project_id = $1 AND cycle_date = $2',
    [project.id, cycle]
  );

  res.json({
    project,
    measurementState,
    cycle,
    visibility: own.runs ? own.hits / own.runs : null,
    avgOrdinal: own.avg_ordinal,
    runs: own.runs,
    engineChecks,
    scanEngines: cycleRow.engines,
    plannedByEngine: cycleRow.planned,
    engines: engines.map((e) => ({ engine: e.engine, rate: e.runs ? e.hits / e.runs : 0, runs: e.runs })),
    competitors: competitors.map((c) => ({ name: c.name, kind: c.kind, rate: c.runs ? c.hits / c.runs : 0 })),
    history: (await comparableSettings(project.id) ? history : []).map((h) => ({ date: h.cycle_date, rate: Number(h.rate) })),
    spend: spend.total
  });
}));

app.get('/api/projects/:id/prompts', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const cycleRow = await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]);
  const cycle = cycleRow?.d;

  /**
   * Every question on the project, whether or not it has been asked.
   *
   * This used to join on runs, so a question added since the last cycle was
   * simply absent: someone adds five questions for a buyer type, opens this
   * tab, and finds nothing. A question that exists but has not run yet is a
   * legitimate state and the list should show it as such.
   */
  const rows = await many(
    `SELECT p.id, p.text, p.cluster, p.intent, p.ai_search_volume, p.active, p.source, p.revises_prompt_id, p.origin_details,
            EXISTS (SELECT 1 FROM reporting_runs history WHERE history.prompt_id = p.id) AS has_history,
            (SELECT id FROM prompts newer WHERE newer.revises_prompt_id = p.id ORDER BY id DESC LIMIT 1) AS replaced_by,
            p.persona_id, pe.name AS persona, pe.descriptor AS persona_descriptor,
            r.id AS run_id, r.engine, r.run_index, r.ok, r.error, r.no_overview,
            (r.citation_evidence->>'citationCollection'='recorded' AND NOT EXISTS(SELECT 1 FROM citations c WHERE c.run_id=r.id AND (c.resolution_status='unresolved' OR NOT ${nonGotoSql}))) AS citation_available, m.mentioned, m.ordinal, m.snippet,
            -- Being linked as a source is a different outcome from being named
            -- in the text, and the more valuable one. Reporting only the second
            -- made a citation with no mention read as no visibility at all.
            EXISTS (
              SELECT 1 FROM citations c
              WHERE ${nonGotoSql} AND c.run_id = r.id
                AND lower(regexp_replace(c.domain, '^www\.', '')) = lower(regexp_replace($3, '^www\.', ''))
            ) AS cited
     FROM prompts p
     LEFT JOIN personas pe ON pe.id = p.persona_id
     LEFT JOIN reporting_runs r ON r.prompt_id = p.id AND r.cycle_date = $2
     LEFT JOIN mentions m ON m.run_id = r.id
       AND m.entity_id = (SELECT id FROM entities
                          WHERE project_id = $1 AND kind = 'owned'
                          ORDER BY id LIMIT 1)
     WHERE p.project_id = $1
     ORDER BY p.persona_id NULLS FIRST, p.id, r.engine, r.run_index`,
    [project.id, cycle, project.domain]
  );

  const citations = await many(
    `SELECT r.prompt_id, c.domain, ${sourceCountSql}::int AS n
     FROM citations c JOIN reporting_runs r ON r.id = c.run_id
     WHERE ${nonGotoSql} AND r.project_id = $1 AND r.cycle_date = $2
     GROUP BY r.prompt_id, c.domain ORDER BY n DESC`,
    [project.id, cycle]
  );

  const fanOut = await many(
    `SELECT r.prompt_id, q AS query, COUNT(*)::int AS n
     FROM reporting_runs r, UNNEST(r.fan_out_queries) AS q
     WHERE r.project_id = $1 AND r.cycle_date = $2 AND r.ok
     GROUP BY r.prompt_id, q ORDER BY n DESC`,
    [project.id, cycle]
  );

  const byPrompt = new Map();
  for (const row of rows) {
    if (!byPrompt.has(row.id)) {
      byPrompt.set(row.id, {
        id: row.id,
        text: row.text,
        cluster: row.cluster,
        intent: row.intent,
        volume: row.ai_search_volume,
        active: row.active,
        source: row.source,
        revisesPromptId: row.revises_prompt_id,
        replacedBy: row.replaced_by,
        originDetails: row.origin_details,
        hasHistory: row.has_history,
        personaId: row.persona_id,
        persona: row.persona,
        personaDescriptor: row.persona_descriptor,
        runs: [],
        snippet: null,
        citations: [],
        fanOut: []
      });
    }
    const p = byPrompt.get(row.id);
    // A left join produces a row with no run for a question never asked.
    if (row.run_id) {
      p.runs.push({ ok:row.ok,error:row.error,noOverview:row.no_overview,citationAvailable:Boolean(row.citation_available), engine: row.engine, mentioned: row.mentioned, ordinal: row.ordinal, cited: row.cited });
    }
    if (!p.snippet && row.snippet) p.snippet = row.snippet;
  }
  for (const c of citations) {
    const p = byPrompt.get(c.prompt_id);
    if (p && p.citations.length < 6) p.citations.push({ domain: c.domain, n: c.n });
  }
  for (const f of fanOut) {
    const p = byPrompt.get(f.prompt_id);
    if (p && p.fanOut.length < 4) p.fanOut.push(f.query);
  }

  const out = [...byPrompt.values()].map((p) => ({
    ...p,
    // Never asked is not the same as asked and not named, and a rate of zero
    // would say the second.
    ...measuredQuestionRates(p.runs), citationComplete:p.runs.filter(r=>r.mentioned!=null).every(r=>r.citationAvailable), attempted:p.runs.length, failed:p.runs.filter(r=>!r.ok).length
  }));

  res.json(out);
}));

/**
 * Everything needed to show movement over time. One endpoint rather than
 * several, because every chart on the page shares the same cycle axis.
 */
app.get('/api/projects/:id/history', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const historyMany = async (stage, sql, params) => {
    const began = Date.now();
    try { return await many(sql, params); }
    finally {
      const elapsedMs = Date.now() - began;
      if (elapsedMs >= 1000) console.warn('[history-slow]', JSON.stringify({projectId: project.id, stage, elapsedMs}));
    }
  };

  const cycles = await historyMany('cycles',
    `SELECT r.cycle_date AS date,
            COUNT(*)::int AS runs,
            SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate,
            AVG(m.ordinal)::float AS avg_ordinal
     FROM reporting_runs r
     JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
     WHERE r.project_id = $1 AND r.ok
     GROUP BY r.cycle_date
     ORDER BY r.cycle_date`,
    [project.id]
  );

  // Overview only displays the number of measured days. Do not load every
  // trend breakdown and comparison before it can show the next action.
  if (req.query.summary === '1') return res.json({ cycles });
  const settingsComparable = await comparableSettings(project.id);

  /**
   * The same line, over only the questions asked in every cycle.
   *
   * The series above divides by whatever was measured that cycle, so adding
   * questions moves it even when nothing about the brand changed. One live
   * project went from 209 measured answers to 1,324 across eight cycles: its
   * rate fell from 10% to 4.5% and read as a decline, while the questions
   * present throughout did not move at all.
   *
   * A question is only comparable on the same engine, because a question
   * asked on three engines early and six later is a different measurement
   * under the same name. Cycles where nothing survives are returned as null
   * rather than zero: no comparable questions is not a visibility of nought.
   */
  const comparable = settingsComparable
    ? await historyMany('comparable', comparableHistorySql, [project.id]) : [];

  const notes = await historyMany('notes',
    'SELECT at AS date, note, detail FROM method_notes WHERE project_id = $1 ORDER BY at',
    [project.id]
  );

  const byEngine = await historyMany('byEngine',
    `SELECT r.cycle_date AS date, r.engine,
            SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate
     FROM reporting_runs r
     JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
     WHERE r.project_id = $1 AND r.ok
     GROUP BY r.cycle_date, r.engine
     ORDER BY r.cycle_date`,
    [project.id]
  );

  const byEntity = await historyMany('byEntity',
    `SELECT r.cycle_date AS date, e.name, e.kind,
            SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate
     FROM reporting_runs r
     JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id
     WHERE r.project_id = $1 AND r.ok
     GROUP BY r.cycle_date, e.id
     ORDER BY r.cycle_date`,
    [project.id]
  );

  const spend = await historyMany('spend',
    `SELECT cycle_date AS date, COALESCE(SUM(cost_usd),0)::float AS cost, COUNT(*)::int AS calls
     FROM runs WHERE project_id = $1 GROUP BY cycle_date ORDER BY cycle_date`,
    [project.id]
  );

  // Question-level movement between the two most recent cycles, which is
  // where a client's "what changed and why" question actually gets answered.
  /**
   * Below this, a single flip swamps the signal. Three is the smallest number
   * at which a question can move without going straight from all to nothing.
   */
  const MIN_MOVER_RUNS = 3;
  let movers = [];
  let moversHeldBack = 0;
  if (cycles.length >= 2 && settingsComparable) {
    const latest = cycles[cycles.length - 1].date;
    const prior = cycles[cycles.length - 2].date;
    movers = await historyMany('movers',
      /**
       * Sorting by the size of the change puts the least reliable rows first.
       *
       * A question asked once is named or not: 100% or 0%, nothing between.
       * Ranked by absolute movement, those flips beat every real change on
       * the page, so the panel headed "what moved" filled with whatever had
       * the smallest sample. A 50 to 0 built on two answers and one answer is
       * not a finding, and it was being shown in red as though it were.
       *
       * Both sides now need at least MIN_RUNS answers, and the counts travel
       * with the rates so the reader can see what each figure rests on.
       */
      `WITH per AS (
         SELECT p.id, p.text, r.cycle_date,
                COUNT(*)::int AS runs,
                SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate
         FROM reporting_runs r
         JOIN prompts p ON p.id = r.prompt_id
         JOIN mentions m ON m.run_id = r.id
         JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
         WHERE r.project_id = $1 AND r.ok AND r.cycle_date IN ($2, $3)
         GROUP BY p.id, r.cycle_date
       )
       SELECT a.id, a.text,
              b.rate AS before, a.rate AS after, (a.rate - b.rate) AS delta,
              b.runs AS before_runs, a.runs AS after_runs
       FROM per a JOIN per b ON b.id = a.id AND b.cycle_date = $3
       WHERE a.cycle_date = $2
         AND a.rate IS DISTINCT FROM b.rate
         AND a.runs >= $4 AND b.runs >= $4
       ORDER BY ABS(a.rate - b.rate) DESC
       LIMIT 8`,
      [project.id, latest, prior, MIN_MOVER_RUNS]
    );

    // How many questions moved but were too thinly sampled to report. The
    // number is the argument for asking each question more than once.
    const held = await one(
      `WITH per AS (
         SELECT p.id, r.cycle_date, COUNT(*)::int AS runs,
                SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate
         FROM reporting_runs r
         JOIN prompts p ON p.id = r.prompt_id
         JOIN mentions m ON m.run_id = r.id
         JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
         WHERE r.project_id = $1 AND r.ok AND r.cycle_date IN ($2, $3)
         GROUP BY p.id, r.cycle_date
       )
       SELECT COUNT(*)::int AS n
       FROM per a JOIN per b ON b.id = a.id AND b.cycle_date = $3
       WHERE a.cycle_date = $2 AND a.rate IS DISTINCT FROM b.rate
         AND (a.runs < $4 OR b.runs < $4)`,
      [project.id, latest, prior, MIN_MOVER_RUNS]
    );
    moversHeldBack = held?.n || 0;
  }

  res.json({
    project: { name: project.name, brand_name: project.brand_name },
    cycles: cycles.map((c) => ({ ...c, rate: Number(c.rate), avg_ordinal: c.avg_ordinal })),
    settingsComparable,
    measurementBasis: 'Daily charts use the latest completed measurement per day. Changed or unknown settings prevent a like-for-like comparison.',
    comparable: (settingsComparable ? comparable : []).map((c) => ({ ...c, rate: Number(c.rate) })),
    notes,
    byEngine: byEngine.map((r) => ({ ...r, rate: Number(r.rate) })),
    byEntity: byEntity.map((r) => ({ ...r, rate: Number(r.rate) })),
    spend,
    movers: movers.map((m) => ({ ...m, before: Number(m.before), after: Number(m.after), delta: Number(m.delta) })),
    // Say why the panel is empty. An empty list with no explanation reads as
    // "nothing changed", which is a different and stronger claim than
    // "nothing changed by more than the noise".
    moversMinRuns: MIN_MOVER_RUNS,
    moversHeldBack
  });
}));

app.get('/api/projects/:id/recommendations', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const entitlements=await getEntitlements(req.session.orgId);
  if(entitlements.actionPreview){const rows=await many("SELECT id,title,evidence FROM recommendations WHERE project_id=$1 AND status IN ('open','doing') AND evidence ? 'action_plan' ORDER BY id",[project.id]);return res.json({tasks:previewActions(rows),previewOnly:true});}

  const status = String(req.query.status || 'open');
  const valid = ['open', 'doing', 'done', 'dismissed', 'all', 'active'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Unknown status filter' });

  const decision = String(req.query.decision || 'all');
  if (!['all','ready','investigate','no_change'].includes(decision)) return res.status(400).json({error:'Unknown decision filter'});
  const decisionWhere = decision === 'all' ? '' : ` AND COALESCE(review_decision->>'stage','investigate') = '${decision}'`;

  const kind = String(req.query.kind || 'all');
  if (!['all', 'sources', 'questions', 'competitors', 'other'].includes(kind)) return res.status(400).json({error: 'Unknown focus filter'});
  const kindSql = `CASE
    WHEN type IN ('source_gap', 'competitor_page') THEN 'sources'
    WHEN type = 'competitor_comparison' THEN 'competitors'
    WHEN type = 'content_gap' OR COALESCE(evidence->>'prompt_id', '') NOT IN ('', '0', 'false') THEN 'questions'
    ELSE 'other' END`;
  const kindWhere = kind === 'all' ? '' : ` AND (${kindSql}) = '${kind}'`;

  // Review order: due work, work in progress, then buyer questions before source research.
  // This is not a forecast of impact or a comparison of incompatible demand figures.
  const where =
    status === 'all' ? '' :
    status === 'active' ? "AND status IN ('open','doing')" :
    'AND status = $2';
  const params = ['all', 'active'].includes(status) ? [project.id] : [project.id, status];
  const offset = Number(req.query.offset || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({error:'Unknown action page'});

  const rows = await many(
    `SELECT * FROM recommendations
     WHERE project_id = $1 ${where} ${kindWhere} ${decisionWhere}
     ORDER BY
       CASE WHEN due_date IS NOT NULL AND due_date <= CURRENT_DATE AND status IN ('open','doing') THEN 0 ELSE 1 END,
       CASE WHEN due_date <= CURRENT_DATE AND status IN ('open','doing') THEN due_date END NULLS LAST,
       CASE WHEN status='doing' THEN 0 ELSE 1 END,
       CASE WHEN review_decision->>'stage'='ready' THEN 0 WHEN review_decision->>'stage'='no_change' THEN 2 ELSE 1 END,
       CASE WHEN evidence ? 'action_plan' THEN 0 ELSE 1 END,
       CASE WHEN (${kindSql})='questions' THEN 0 WHEN (${kindSql})='competitors' THEN 1 WHEN (${kindSql})='sources' THEN 3 ELSE 2 END,
       CASE WHEN type='content_gap' THEN 0 ELSE 1 END,
       id ASC
     LIMIT 100 OFFSET $${params.length+1}`,
    [...params, offset]
  );

  const counts = await one(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'open')::int      AS open,
       COUNT(*) FILTER (WHERE status = 'doing')::int     AS doing,
       COUNT(*) FILTER (WHERE status = 'done')::int      AS done,
       COUNT(*) FILTER (WHERE status = 'dismissed')::int AS dismissed,
       COUNT(*) FILTER (WHERE due_date <= CURRENT_DATE AND status IN ('open','doing'))::int AS overdue,
       COUNT(*)::int AS total
     FROM recommendations WHERE project_id = $1 ${kindWhere} ${decisionWhere}`,
    [project.id]
  );

  // Focus counts cover the selected status across all rows, not only the 100 returned cards.
  const groups = await many(`SELECT (${kindSql}) AS kind, COUNT(*)::int AS count
    FROM recommendations WHERE project_id = $1 ${where} ${decisionWhere} GROUP BY 1`, params);
  const focusCounts = {all: 0, questions: 0, sources: 0, competitors: 0, other: 0};
  for (const group of groups) { focusCounts[group.kind] = group.count; focusCounts.all += group.count; }

  const people = await many(
    `SELECT DISTINCT assignee FROM recommendations
     WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1) AND assignee IS NOT NULL AND assignee <> ''
     ORDER BY assignee`,
    [req.session.orgId]
  );
  const members = await many('SELECT email FROM users WHERE org_id = $1 ORDER BY email', [req.session.orgId]);

  const reportNotes=new Map((await many('SELECT recommendation_id,title,notes FROM report_review_notes WHERE project_id=$1',[project.id])).map(r=>[r.recommendation_id,r]));
  res.json({
    tasks: await attachSourceReviews(project, rows.map(r=>({...r,reportIncluded:reportNotes.has(r.id),reportOutdated:reportNotePreview(r,reportNotes.get(r.id)).changed}))),
    counts,
    focusCounts,
    limit: 100,
    offset,
    nextOffset: offset + rows.length < (status === 'active' ? counts.open + counts.doing : status === 'all' ? counts.total : counts[status]) ? offset + rows.length : null,
    people: [...new Set([...members.map((m) => m.email), ...people.map((p) => p.assignee)])]
  });
}));

/**
 * Read the page that was actually cited and explain why. This is the answer
 * to "why them and not me", which no amount of generic advice can give.
 */
app.put('/api/recommendations/:recId/review-decision', requireAuth, wrap(async(req,res)=>{
 let decision;
 try {decision=validateDecision(req.body);} catch(error) {return res.status(400).json({error:error.message});}
 decision.reviewed_at=new Date().toISOString();
 const row=await one(`UPDATE recommendations SET review_decision=$3::jsonb,updated_at=now()
 WHERE id=$1 AND project_id IN (SELECT id FROM projects WHERE org_id=$2) RETURNING review_decision`,
 [Number(req.params.recId),req.session.orgId,JSON.stringify(decision)]);
 if(!row) return res.status(404).json({error:'Action not found'});
 res.json(row.review_decision);
}));

app.get('/api/recommendations/:recId/report-note-preview', requireAuth, wrap(async(req,res)=>{
 const rec=await one(`SELECT r.id,r.project_id,r.title,r.notes,r.review_decision FROM recommendations r JOIN projects p ON p.id=r.project_id WHERE r.id=$1 AND p.org_id=$2`,[Number(req.params.recId),req.session.orgId]);
 if(!rec) return res.status(404).json({error:'Action not found'});
 const saved=await one('SELECT title,notes FROM report_review_notes WHERE recommendation_id=$1 AND project_id=$2',[rec.id,rec.project_id]);
 res.json(reportNotePreview(rec,saved));
}));

app.post('/api/recommendations/:recId/report-note', requireAuth, wrap(async(req,res)=>{
 const rec=await one(`SELECT r.id,r.project_id,r.title,r.notes,r.review_decision FROM recommendations r JOIN projects p ON p.id=r.project_id WHERE r.id=$1 AND p.org_id=$2`,[Number(req.params.recId),req.session.orgId]);
 if(!rec) return res.status(404).json({error:'Action not found'});
 if(typeof req.body?.include!=='boolean') return res.status(400).json({error:'Choose include or remove.'});
 if(!req.body.include) {await query('DELETE FROM report_review_notes WHERE recommendation_id=$1 AND project_id=$2',[rec.id,rec.project_id]);return res.json({included:false});}
 const saved=await one('SELECT title,notes FROM report_review_notes WHERE recommendation_id=$1 AND project_id=$2',[rec.id,rec.project_id]);
 const preview=reportNotePreview(rec,saved);
 if(req.body.version!==preview.version) return res.status(409).json({error:'The action or report copy changed. Open the preview again before updating.'});
 if(!preview.canInclude) return res.status(400).json({error:'Save a reviewed decision or note of 12,000 characters or fewer first.'});
 const draft=preview.proposed;
 await query(`INSERT INTO report_review_notes(recommendation_id,project_id,title,notes,decision_snapshot) VALUES($1,$2,$3,$4,$5::jsonb)
 ON CONFLICT(recommendation_id) DO UPDATE SET title=EXCLUDED.title,notes=EXCLUDED.notes,decision_snapshot=EXCLUDED.decision_snapshot,selected_at=now()`,[rec.id,rec.project_id,draft.title,draft.notes,rec.review_decision?.stage?JSON.stringify(rec.review_decision):null]);
 res.json({included:true});
}));

/**
 * Delete an action outright. Dismissing keeps it in the record; deleting
 * removes it and suppresses the fingerprint so the next cycle does not
 * regenerate it. Reversible from the Dismissed filter.
 */
app.delete('/api/recommendations/:recId', requireAuth, wrap(async (req, res) => {
  const rec = await one(
    `SELECT r.id, r.project_id, r.fingerprint, r.title FROM recommendations r
     JOIN projects p ON p.id = r.project_id
     WHERE r.id = $1 AND p.org_id = $2`,
    [Number(req.params.recId), req.session.orgId]
  );
  if (!rec) return res.status(404).json({ error: 'Action not found' });

  await query(
    `INSERT INTO recommendation_suppressions (project_id, fingerprint, title)
     VALUES ($1,$2,$3) ON CONFLICT (project_id, fingerprint) DO NOTHING`,
    [rec.project_id, rec.fingerprint, rec.title]
  );
  await query('DELETE FROM recommendations WHERE id = $1', [rec.id]);

  const n = await one('SELECT COUNT(*)::int AS n FROM recommendation_suppressions WHERE project_id = $1', [rec.project_id]);
  res.json({ ok: true, suppressed: n.n });
}));

app.get('/api/projects/:id/suppressed', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  res.json(
    await many(
      'SELECT id, fingerprint, title, created_at FROM recommendation_suppressions WHERE project_id = $1 ORDER BY created_at DESC',
      [project.id]
    )
  );
}));

/** Let a deleted action come back on the next cycle. */
app.delete('/api/projects/:id/suppressed/:suppressionId', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const result = await query('DELETE FROM recommendation_suppressions WHERE id = $1 AND project_id = $2', [
    Number(req.params.suppressionId), project.id
  ]);
  if (!result.rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

app.post('/api/projects/:id/teardown', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const url = String(req.body?.url || '').trim();
  const question = String(req.body?.question || '').trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'That action has no page to analyse' });
  if (!question) return res.status(400).json({ error: 'No question is attached to that action' });

  const competitors = await many("SELECT domain FROM entities WHERE project_id = $1 AND kind = 'competitor'", [project.id]);
  const { classifySource } = await import('./lib/teardown.js');
  const { kind } = classifySource(new URL(url).hostname, {
    ownDomain: project.domain,
    competitorDomains: competitors.map((c) => c.domain)
  });

  try {
    const result = await teardown({ url, question, kind, ownBrand: project.brand_name, ownDomain: project.domain });
    if (!result.ok) return res.status(422).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
}));

app.patch('/api/recommendations/:recId', requireAuth, wrap(async (req, res) => {
  const { status, assignee, dueDate, notes } = req.body || {};

  // Read the current assignee first, so a genuine change can be told from a
  // re-save of the same value.
  const previous = await one(
    `SELECT r.assignee FROM recommendations r JOIN projects p ON p.id = r.project_id
     WHERE r.id = $1 AND p.org_id = $2`,
    [Number(req.params.recId), req.session.orgId]
  );

  if (status !== undefined && !['open', 'doing', 'done', 'dismissed'].includes(status)) {
    return res.status(400).json({ error: 'Unknown status' });
  }
  if (dueDate !== undefined && dueDate !== null && dueDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return res.status(400).json({ error: 'Use a date in YYYY-MM-DD form' });
  }

  const row = await one(
    `UPDATE recommendations SET
       status       = COALESCE($2, status),
       assignee     = CASE WHEN $3::text IS NULL THEN assignee ELSE NULLIF(trim($3), '') END,
       due_date     = CASE WHEN $4::text IS NULL THEN due_date ELSE NULLIF($4, '')::date END,
       notes        = CASE WHEN $5::text IS NULL THEN notes ELSE NULLIF(trim($5), '') END,
       -- A rescheduled or reopened task becomes chaseable again.
       overdue_notified_at = CASE
         WHEN $4::text IS NOT NULL AND NULLIF($4,'')::date IS DISTINCT FROM due_date THEN NULL
         WHEN $2 IN ('open','doing') AND status = 'done' THEN NULL
         ELSE overdue_notified_at END,
       started_at   = CASE WHEN $2 = 'doing' AND started_at IS NULL THEN now() ELSE started_at END,
       completed_at = CASE WHEN $2 = 'done' THEN now()
                           WHEN $2 IN ('open','doing') THEN NULL
                           ELSE completed_at END,
       updated_at   = now()
     WHERE id = $1 AND project_id IN (SELECT id FROM projects WHERE org_id = $6)
     RETURNING *`,
    [
      Number(req.params.recId),
      status ?? null,
      assignee === undefined ? null : String(assignee),
      dueDate === undefined ? null : String(dueDate ?? ''),
      notes === undefined ? null : String(notes),
      req.session.orgId
    ]
  );
  if (!row) return res.status(404).json({ error: 'Action not found' });

  // Tell the person the work was given to. Once per assignment: re-saving a
  // due date or a note must not send it again.
  const newlyAssigned =
    assignee !== undefined &&
    row.assignee &&
    row.assignee !== previous?.assignee &&
    looksLikeEmail(row.assignee);

  /**
   * Whether the email actually went is reported back, not assumed.
   *
   * Sending is deliberately fire-and-forget so a mail outage cannot break the
   * task board. The cost is that a broken sender is invisible until someone
   * says "they never got it", which is exactly what happened.
   */
  if (newlyAssigned) {
    const project = await one('SELECT name, domain FROM projects WHERE id = $1', [row.project_id]);
    const me = await one('SELECT email FROM users WHERE id = $1', [req.session.userId]);
    notifyAssignment({
      to: row.assignee,
      assignedBy: me?.email || null,
      site: project?.name || project?.domain || 'your site',
      task: row,
      appUrl: tasksLinkFor(row.assignee, req.session.orgId, req)
    });
    await query('UPDATE recommendations SET assigned_notified_at = now() WHERE id = $1', [row.id]);
  }

  // Reported as attempted rather than delivered, since the send resolves
  // after this response. The UI checks the log a moment later.
  res.json({ ...row, notified: newlyAssigned, mailConfigured: emailConfigured || Boolean(process.env.RESEND_API_KEY) });
}));

app.get('/api/projects/:id/sources', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const cycleRow = await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]);
  if (!cycleRow?.d) return res.json([]);
  const rows = await many(
    `SELECT c.domain, ${sourceCountSql}::int AS citations, COUNT(DISTINCT r.prompt_id)::int AS prompts
     FROM citations c JOIN reporting_runs r ON r.id = c.run_id
     WHERE ${nonGotoSql} AND r.project_id = $1 AND r.cycle_date = $2
     GROUP BY c.domain ORDER BY citations DESC LIMIT 20`,
    [project.id, cycleRow.d]
  );
  const own = project.domain.replace(/^www\./, '');
  res.json(rows.map((r) => ({ ...r, owned: r.domain === own })));
}));

/**
 * Search demand per cluster: real impressions and clicks beside the AI named
 * rate. Sources are the search consoles, the only place impressions exist.
 * Google today; Bing joins the same shape when connected, which is why the
 * response carries a source list rather than assuming one console.
 */
app.get('/api/projects/:id/demand', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const { demandByCluster, DEMAND_METHOD, DEMAND_WINDOW_DAYS } = await import('./lib/demand.js');
  const sources = [];
  let queries = [];

  if (project.gsc_site_url && gscAuth(project).connected) {
    try {
      const { fetchQueries } = await import('./lib/gsc.js');
      const rows = await fetchQueries(project, { days: DEMAND_WINDOW_DAYS });
      queries = rows.map((r) => ({ ...r, source: 'google' }));
      sources.push({ name: 'Google Search Console', queries: rows.length, ok: true });
    } catch (err) {
      // A console that failed is not a console that reported nothing.
      sources.push({ name: 'Google Search Console', ok: false, error: err.message });
    }
  } else {
    sources.push({ name: 'Google Search Console', ok: false, error: 'not connected' });
  }

  const rows = queries.length ? await demandByCluster(project.id, queries) : [];
  res.json({ rows, sources, method: DEMAND_METHOD, windowDays: DEMAND_WINDOW_DAYS });
}));

app.get('/api/projects/:id/traffic', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const {aiTraffic}=await import('./lib/report.js');
  const {trafficReportHtml}=await import('./lib/traffic-html.js');
  const traffic=await aiTraffic(project.id,req.query.days||30,{window:req.query.report==='1'?'saved':'rolling'});
  res.json({...traffic,html:trafficReportHtml(traffic)});
}));

/* ---------------- setup: projects, competitors, questions ---------------- */

/** The picker must distinguish a configured country from a missing mapping. */
app.get('/api/locations/:country', requireAuth, wrap(async (req, res) => {
  const iso = String(req.params.country || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(iso)) return res.status(400).json({ error: 'Choose a market before continuing.' });
  const { googleLocations } = await import('./lib/dataforseo.js');
  const countryLocation = LOCATIONS[iso] || null;
  try {
    const places = await googleLocations(iso);
    // Offer whole-country coverage and cities consistently in every market.
    // Keep an existing project's verified choice without widening its coverage.
    const selected = typeof req.query.selected === 'string' ? req.query.selected : '';
    const seen = new Set();
    const cities = places.filter(place => /^city$/i.test(String(place.type || '').trim()) || (selected && place.name === selected))
      .filter(place=>{const key=String(place.name||'').normalize('NFKC').trim().toLowerCase();if(!key||seen.has(key))return false;seen.add(key);return true;});
    res.json({ country: iso, countryLocation, cities });
  } catch {
    res.json({ country: iso, countryLocation, cities: [], unavailable: 'Location lookup unavailable. Retry before selecting a city.' });
  }
}));

app.post('/api/discover', requireAuth, wrap(async (req, res) => {
  const result = await discoverSite(req.body?.domain);
  if (!result.ok) return res.status(422).json(result);
  res.json(result);
}));

app.post('/api/projects', requireAuth, wrap(async (req, res) => {
  const { name, domain, brandName, aliases, ambiguousName, category, market, locationName, qualifier, competitors, generate } = req.body || {};

  const cleanDomain = String(domain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');

  if (!cleanDomain.includes('.')) return res.status(400).json({ error: 'Enter a domain, for example yourcompany.com' });
  if (!brandName?.trim()) return res.status(400).json({ error: 'Enter the brand name as customers would say it' });

  const existing = await one('SELECT id FROM projects WHERE org_id = $1 AND domain = $2', [req.session.orgId, cleanDomain]);
  if (existing) return res.status(409).json({ error: 'You are already tracking that domain' });

  const blocked = await checkCanAddSite(req.session.orgId);
  if (blocked) return res.status(402).json({ error: blocked, upgrade: true });

  let demoQuestions;
  try{demoQuestions=selectedDemoQuestions(req.body?.demoQuestions);}catch(e){return res.status(400).json({error:e.message});}
  const setupEntitlements=await getEntitlements(req.session.orgId);
  if(demoQuestions.length>setupEntitlements.plan.questions)return res.status(402).json({error:'The selected questions exceed your plan allowance.',upgrade:true});

  const quickStart = req.body?.quickStart === true || setupEntitlements.quickStart?.enabled;
  if(quickStart && !setupEntitlements.advanced && setupEntitlements.quickStart?.used)return res.status(402).json({error:'Your free Quick Start report has been used. Upgrade to scan another business.',upgrade:true});
  const startingEngines = quickStart ? ['chatgpt','perplexity'] : ENGINE_IDS.slice(0, setupEntitlements.plan.engines);

  const marketCode = String(market || '').trim().toUpperCase();
  const city = { name: String(locationName || '').trim() || null };
  const location = await measurementLocation({ market: marketCode, location_name: city.name, engines: startingEngines }, { requireGoogle: !quickStart });
  if (!location.ok) return res.status(422).json(location);

  const project = await one(
    `INSERT INTO projects (org_id, name, domain, brand_name, aliases, market, language, category, qualifier, engines, location_name, setup_step)
     VALUES ($1,$2,$3,$4,$5,$6,'en',$7,$8,$9,$10,'sources') RETURNING *`,
    [
      req.session.orgId,
      (name || brandName).trim(),
      cleanDomain,
      brandName.trim(),
      Array.isArray(aliases) ? aliases.map((a) => String(a).trim()).filter(Boolean).slice(0, 10) : [],
      marketCode,
      (category || 'business').trim(),
      (qualifier || '').trim(),
      startingEngines,
      city.name
    ]
  );

  if (quickStart) {
    if(!setupEntitlements.advanced)await query('UPDATE orgs SET quick_start_enabled=true WHERE id=$1',[req.session.orgId]);
    await query("UPDATE projects SET quick_start=true,runs_per_cycle=1,auto_cycle=false,language=$2,setup_step='questions' WHERE id=$1",[project.id,req.body.language==='ar'?'ar':'en']);
    Object.assign(project,{quick_start:true,language:req.body.language==='ar'?'ar':'en',runs_per_cycle:1});
  }
  await query(
    `INSERT INTO entities (project_id, name, domain, kind, aliases, ambiguous_name) VALUES ($1,$2,$3,'owned',$4,$5)
     ON CONFLICT (project_id, name) DO NOTHING`,
    [project.id, project.brand_name, project.domain, project.aliases, ambiguousName === true]
  );

  for (const c of Array.isArray(competitors) ? competitors.slice(0, 20) : []) {
    const cName = String(c.name || '').trim();
    if (!cName) continue;
    await query(
      `INSERT INTO entities (project_id, name, domain, kind) VALUES ($1,$2,$3,'competitor')
       ON CONFLICT (project_id, name) DO NOTHING`,
      [project.id, cName, String(c.domain || '').trim().replace(/^https?:\/\//, '').replace(/^www\./, '') || null]
    );
  }

  const entitlements = setupEntitlements;
  let added = 0;
  for(const text of demoQuestions){
    const inserted=await query(`INSERT INTO prompts(project_id,text,cluster,intent,ai_search_volume,source,origin_details) VALUES($1,$2,'custom','commercial',NULL,'custom',$3) ON CONFLICT(project_id,text) DO NOTHING`,[project.id,text,JSON.stringify({entry:'demo_setup',userSelected:true,measurementImported:false})]);
    added+=inserted.rowCount;
  }
  const remaining=Math.max(0,Math.min(20,entitlements.plan.questions)-added);
  let questionGenerationWarning=null;
  if(generate !== false && remaining>0){
    try{
      const prompts=await generatePrompts({brand:project.brand_name,domain:project.domain,category:project.category,market:project.location_name||MARKET_NAMES[project.market]||project.market,qualifier:project.qualifier,count:remaining,language:project.language,quickStart});
      if(!baselineCoverage(prompts,remaining).complete)questionGenerationWarning=`Your site is saved. ${prompts.length} usable question suggestions were returned. Review them and add more relevant questions if needed.`;
      for(const p of prompts.slice(0,remaining)){
        const inserted=await query(`INSERT INTO prompts(project_id,text,cluster,intent,ai_search_volume) VALUES($1,$2,$3,$4,$5) ON CONFLICT(project_id,text) DO NOTHING`,[project.id,p.text,p.cluster,p.intent,p.ai_search_volume]);
        added+=inserted.rowCount;
      }
    }catch(error){void notifyQuestionPreparationFailure({project,userId:req.session.userId,stage:'New project setup',error});questionGenerationWarning='Your site and selected questions are saved. Additional question suggestions were unavailable. Review your questions before running a measurement.';console.error('Question generation during setup failed:',error.message);}
  }

  res.json({ ok: true, project, promptsAdded: added, questionGenerationWarning });
}));

app.patch('/api/projects/:id', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const { name, brandName, aliases, category, qualifier, market, locationName, ambiguousName, runsPerCycle, engines, autoCycle } = req.body || {};

  /**
   * The city is resolved against whichever country ends up applying, not the
   * one already stored, so switching country and city in the same save is
   * checked as the pair it is. Sending an empty string clears the city back
   * to the whole country; omitting the field leaves it alone.
   */
  const nextMarket = market === undefined ? project.market : String(market || '').trim().toUpperCase();
  const locationChanged = locationName !== undefined || (market !== undefined && nextMarket !== project.market);
  const nextCity = locationName !== undefined ? String(locationName || '').trim() || null : locationChanged ? null : project.location_name;

  let engineList = null;
  if (Array.isArray(engines)) {
    const ent = await getEntitlements(req.session.orgId);
    engineList = engines.filter((e) => ENGINE_IDS.includes(e)).slice(0, ent.plan.engines);
    if (!engineList.length) engineList = ['chatgpt'];
  }

  if (market !== undefined || locationName !== undefined || engines !== undefined || autoCycle === true) {
    const location = await measurementLocation({ ...project, market: nextMarket, location_name: nextCity, engines: engineList || project.engines });
    if (!location.ok) return res.status(422).json(location);
  }

  await query(
    `UPDATE projects SET
       name = COALESCE($2, name),
       brand_name = COALESCE($3, brand_name),
       aliases = COALESCE($4, aliases),
       category = COALESCE($5, category),
       qualifier = COALESCE($6, qualifier),
       market = COALESCE($7, market),
       runs_per_cycle = COALESCE($8, runs_per_cycle),
       engines = COALESCE($9, engines),
       auto_cycle = COALESCE($10, auto_cycle),
       -- Not COALESCE: clearing the city back to the whole country is a
       -- deliberate choice and has to be storable as NULL.
       location_name = CASE WHEN $11 THEN $12 ELSE location_name END
     WHERE id = $1`,
    [
      project.id,
      name?.trim() || null,
      brandName?.trim() || null,
      Array.isArray(aliases) ? aliases.map((a) => String(a).trim()).filter(Boolean) : null,
      category?.trim() || null,
      qualifier?.trim() || null,
      market === undefined ? null : nextMarket,
      Number.isInteger(runsPerCycle) ? Math.min(10, Math.max(1, runsPerCycle)) : null,
      engineList,
      typeof autoCycle === 'boolean' ? autoCycle : null,
      locationChanged,
      nextCity
    ]
  );
  // Keep the owned entity in step with the brand name.
  if (brandName?.trim() || aliases || typeof ambiguousName === 'boolean') {
    await query(
      `UPDATE entities SET name = COALESCE($2, name), aliases = COALESCE($3, aliases),
                           ambiguous_name = COALESCE($4, ambiguous_name)
       WHERE project_id = $1 AND kind = 'owned'`,
      [
        project.id,
        brandName?.trim() || null,
        Array.isArray(aliases) ? aliases : null,
        typeof ambiguousName === 'boolean' ? ambiguousName : null
      ]
    );
  }
  res.json({ ok: true });
}));

app.delete('/api/projects/:id', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  await query('DELETE FROM projects WHERE id = $1', [project.id]);
  res.json({ ok: true });
}));

/**
 * Cost per call is not one number. The SERP surfaces (AI Overview, AI Mode)
 * are a flat task fee, while the LLM surfaces carry the engine's own web
 * search charge on top and vary by how much the model retrieves.
 *
 * So rather than quoting a flat rate, use what this account has actually
 * been charged, falling back to conservative defaults until there is data.
 */
app.get('/api/projects/:id/setup-progress', requireAuth, wrap(async (req,res) => {
  const project=await assertProject(req,res);if(!project)return;
  const stored=await one("SELECT to_jsonb(projects)->>'setup_step' AS step FROM projects WHERE id=$1",[project.id]);
  res.json({step:stored?.step||null});
}));
app.post('/api/projects/:id/setup-progress', requireAuth, wrap(async (req,res) => {
  const project=await assertProject(req,res);if(!project)return;
  const step=req.body?.step;
  if(!['website','sources','questions','measurement','recommendations','report','complete'].includes(step))return res.status(400).json({error:'Choose a valid setup step.'});
  if (step === 'measurement') {
    const location = await measurementLocation(project, { requireGoogle: true });
    if (!location.ok) return res.status(422).json(location);
  }
  await query('UPDATE projects SET setup_step=$2 WHERE id=$1',[project.id,step]);
  res.json({step});
}));

app.get('/api/projects/:id/setup', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const entities = await many('SELECT id, name, domain, kind, aliases, ambiguous_name FROM entities WHERE project_id = $1 ORDER BY kind, name', [project.id]);
  const prompts = await many(
    'SELECT id, text, cluster, intent, ai_search_volume, active FROM prompts WHERE project_id = $1 ORDER BY active DESC, id',
    [project.id]
  );
  const pricing = await engineCosts(req.session.orgId);
  const owned = entities.find((e) => e.kind === 'owned') || null;
  const notes = await many('SELECT at, note FROM method_notes WHERE project_id = $1 ORDER BY at DESC LIMIT 5', [project.id]);
  res.json({ project, entities, owned, notes, prompts, ...pricing });
}));

app.get('/api/projects/:id/competitor-review', requireAuth, wrap(async (req,res) => {
  const project=await assertProject(req,res); if(!project) return;
  const sample=await reviewSample(pool,project.id);
  const entities=await many('SELECT * FROM entities WHERE project_id=$1',[project.id]);
  const ignored=await many('SELECT candidate_key FROM competitor_review_decisions WHERE project_id=$1 AND ignored',[project.id]);
  const baselines=await many(`SELECT e.id,e.name,b.measurement_id,b.analysis FROM entities e JOIN competitor_baselines b ON b.entity_id=e.id WHERE e.project_id=$1 ORDER BY e.name`,[project.id]);
  res.json({measurement:sample.measurement,answers:sample.rows.length,limited:sample.limited,
    candidates:competitorCandidates(sample.rows,entities,ignored.map(x=>x.candidate_key)),baselines,tracked:entities.filter(e=>e.kind==='competitor')});
}));
app.post('/api/projects/:id/competitor-review', requireAuth, wrap(async (req,res) => {
  const project=await assertProject(req,res); if(!project) return;
  const {action,key}=req.body || {};
  if(['ignore','restore'].includes(action)) {
    if(typeof key!=='string'||key.length>260||! /^(domain|name):/.test(key)) return res.status(400).json({error:'Invalid candidate'});
    await query(`INSERT INTO competitor_review_decisions(project_id,candidate_key,ignored) VALUES($1,$2,$3)
      ON CONFLICT(project_id,candidate_key) DO UPDATE SET ignored=EXCLUDED.ignored`,[project.id,key,action==='ignore']);
    return res.json({ok:true});
  }
  if(action==='aliases') {
    const {entityId,aliases,expectedAliases,measurementId}=req.body;
    if(!Number.isInteger(Number(entityId))||!Array.isArray(aliases)||!Array.isArray(expectedAliases)||aliases.length>20||aliases.some(a=>typeof a!=='string'||!a.trim()||a.length>120)) return res.status(400).json({error:'Use up to 20 names, each no longer than 120 characters.'});
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project.id]);
      const entity=(await client.query("SELECT * FROM entities WHERE id=$1 AND project_id=$2 AND kind='competitor' FOR UPDATE",[Number(entityId),project.id])).rows[0];
      if(!entity) {await client.query('ROLLBACK');return res.status(404).json({error:'Competitor not found in this project.'});}
      if(JSON.stringify(entity.aliases||[])!==JSON.stringify(expectedAliases)) {await client.query('ROLLBACK');return res.status(409).json({error:'Aliases changed. Reload before saving.'});}
      const sample=await reviewSample(client,project.id);
      if(String(measurementId??'')!==String(sample.measurement?.id??'')) {await client.query('ROLLBACK');return res.status(409).json({error:'The measurement changed. Reload before saving.'});}
      entity.aliases=[...new Set(aliases.map(a=>a.trim()))];
      const analysis=await retrospective(sample.rows,entity);
      analysis.limited=sample.limited;
      analysis.revisedAliases=true;
      await client.query('UPDATE entities SET aliases=$2 WHERE id=$1',[entity.id,entity.aliases]);
      await client.query(`INSERT INTO competitor_baselines(entity_id,measurement_id,analysis) VALUES($1,$2,$3)
        ON CONFLICT(entity_id) DO UPDATE SET measurement_id=EXCLUDED.measurement_id,analysis=EXCLUDED.analysis`,[entity.id,sample.measurement?.id||null,JSON.stringify(analysis)]);
      await client.query('COMMIT');return res.json({ok:true});
    } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
  }
  if(action!=='track'||!Array.isArray(req.body.items)||!req.body.items.length||req.body.items.length>30||req.body.items.some(x=>!x||typeof x!=='object'||Array.isArray(x))) return res.status(400).json({error:'Select between 1 and 30 competitors.'});
  const items=req.body.items.map(x=>({name:String(x.name||'').trim(),domain:domainKey(String(x.domain||'').trim()),
    aliases:Array.isArray(x.aliases)?[...new Set(x.aliases.map(a=>String(a).trim()).filter(Boolean))]:[],ambiguous_name:x.ambiguous===true}));
  if(items.some((x,i)=>!x.name||x.name.length>120||x.aliases.length>20||x.aliases.some(a=>a.length>120)||(req.body.items[i].domain&&!x.domain))) return res.status(400).json({error:'Check names, domains and aliases. Use a valid domain or leave it blank.'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialise additions for this project, including case/domain duplicate checks.
    await client.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project.id]);
    const existing=(await client.query('SELECT * FROM entities WHERE project_id=$1',[project.id])).rows;
    const sample=await reviewSample(client,project.id);
    if(req.body.measurementId != null && String(req.body.measurementId)!==String(sample.measurement?.id)) {
      await client.query('ROLLBACK'); return res.status(409).json({error:'A newer measurement is available. Reload the review before tracking.'});
    }
    const added=[],skipped=[];
    for(const item of items) {
      if(existing.some(e=>[e.name,...(e.aliases||[])].some(n=>n.toLowerCase()===item.name.toLowerCase())||(item.domain&&domainKey(e.domain)===item.domain))) {skipped.push(item.name);continue;}
      const entity=(await client.query(`INSERT INTO entities(project_id,name,domain,kind,aliases,ambiguous_name) VALUES($1,$2,$3,'competitor',$4,$5) RETURNING *`,[project.id,item.name,item.domain||null,item.aliases,item.ambiguous_name])).rows[0];
      const analysis=await retrospective(sample.rows,entity);
      analysis.limited=sample.limited;
      await client.query('INSERT INTO competitor_baselines(entity_id,measurement_id,analysis) VALUES($1,$2,$3)',[entity.id,sample.measurement?.id||null,JSON.stringify(analysis)]);
      existing.push(entity);added.push(entity.name);
    }
    await client.query('COMMIT');res.json({added,skipped});
  } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
}));

app.post('/api/projects/:id/entities', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Enter the competitor name' });
  const domain = String(req.body?.domain || '').trim().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  const row = await one(
    `INSERT INTO entities (project_id, name, domain, kind) VALUES ($1,$2,$3,'competitor')
     ON CONFLICT (project_id, name) DO NOTHING RETURNING *`,
    [project.id, name, domain || null]
  );
  if (!row) return res.status(409).json({ error: 'That name is already tracked' });
  res.json(row);
}));

/**
 * Flag one tracked entity's name as also being an ordinary phrase.
 *
 * Ownership is checked through the project, so an id from another org cannot
 * be edited by guessing the number.
 */
app.patch('/api/entities/:entityId', requireAuth, wrap(async (req, res) => {
  const { ambiguousName } = req.body || {};
  if (typeof ambiguousName !== 'boolean') return res.status(400).json({ error: 'Send ambiguousName as true or false' });

  const entity = await one(
    `SELECT e.id FROM entities e JOIN projects p ON p.id = e.project_id
     WHERE e.id = $1 AND p.org_id = $2`,
    [Number(req.params.entityId), req.session.orgId]
  );
  if (!entity) return res.status(404).json({ error: 'No such competitor' });

  await query('UPDATE entities SET ambiguous_name = $2 WHERE id = $1', [entity.id, ambiguousName]);
  res.json({ ok: true, ambiguousName });
}));

app.delete('/api/entities/:entityId', requireAuth, wrap(async (req, res) => {
  const result = await query(
    `DELETE FROM entities WHERE id = $1 AND kind = 'competitor'
       AND project_id IN (SELECT id FROM projects WHERE org_id = $2)`,
    [Number(req.params.entityId), req.session.orgId]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Competitor not found' });
  res.json({ ok: true });
}));

/** Record what happened to a prompt, so a change log is possible later. */
async function logPromptEvent(projectId, event, { promptId = null, text, previous = null, source = null }) {
  const persona = promptId
    ? (await one('SELECT pe.name FROM prompts p LEFT JOIN personas pe ON pe.id = p.persona_id WHERE p.id = $1', [promptId]))?.name
    : null;
  await query(
    `INSERT INTO prompt_events (project_id, prompt_id, event, text, previous, persona, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [projectId, promptId, event, text, previous, persona || null, source]
  ).catch(() => {});
}

app.post('/api/projects/:id/prompts', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const text = String(req.body?.text || '').trim();
  if (text.length < 10) return res.status(400).json({ error: 'Write the question as a customer would type it' });
  if (text.length > 500) return res.status(400).json({ error: 'Questions are capped at 500 characters by the engines' });
  const overQuestions = await checkCanAddQuestions(req.session.orgId, project.id, 1);
  if (overQuestions) return res.status(402).json({ error: overQuestions, upgrade: true });
  const row = await one(
    `INSERT INTO prompts (project_id, text, cluster, intent, ai_search_volume, source)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (project_id, text) DO NOTHING RETURNING *`,
    [
      project.id,
      text,
      String(req.body?.cluster || 'custom').toLowerCase(),
      ['discovery', 'comparison', 'commercial', 'problem'].includes(req.body?.intent) ? req.body.intent : 'commercial',
      null,
      req.body?.source === 'topic' ? 'topic' : 'custom'
    ]
  );
  if (!row) return res.status(409).json({ error: 'That question is already tracked' });
  await logPromptEvent(project.id, 'added', { promptId: row.id, text: row.text, source: row.source });
  res.json(row);
}));

/**
 * Pause or resume every question on a site in one request.
 *
 * Resuming respects the plan: if there are more questions than the plan
 * allows we resume questions in creation order up to the ceiling and say how
 * many were left paused, rather than failing the whole thing.
 */
app.post('/api/projects/:id/prompts/bulk', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const active = Boolean(req.body?.active);

  if (!active) {
    const r = await query('UPDATE prompts SET active = false WHERE project_id = $1 AND active', [project.id]);
    return res.json({ ok: true, changed: r.rowCount, activeNow: 0, capped: 0 });
  }

  const ent = await getEntitlements(req.session.orgId);
  const limit = ent.plan.questions;

  // Stable creation order; generated volumes are not measured demand.
  await query(
    `UPDATE prompts SET active = (id IN (
       SELECT id FROM prompts q WHERE project_id = $1
       AND NOT EXISTS (SELECT 1 FROM prompts newer WHERE newer.revises_prompt_id = q.id)
       ORDER BY id, id
       LIMIT $2
     )) WHERE project_id = $1`,
    [project.id, limit]
  );

  const counts = await one(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE active)::int AS active
     FROM prompts WHERE project_id = $1`,
    [project.id]
  );

  res.json({
    ok: true,
    activeNow: counts.active,
    capped: counts.total - counts.active,
    limit,
    planName: ent.plan.name
  });
}));

app.post('/api/prompts/:promptId/revise', requireAuth, wrap(async (req, res) => {
  try {
    const result = await reviseQuestion({ orgId: req.session.orgId, promptId: Number(req.params.promptId),
      text: req.body?.text, expectedText: req.body?.expectedText });
    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    throw error;
  }
}));

app.patch('/api/prompts/:promptId', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.promptId);
  const current = await one(`SELECT q.* FROM prompts q JOIN projects p ON p.id = q.project_id
    WHERE q.id = $1 AND p.org_id = $2`, [id, req.session.orgId]);
  if (!current) return res.status(404).json({error: 'Question not found'});
  if (req.body?.active === true && !current.active) {
    const newer = await one('SELECT id FROM prompts WHERE revises_prompt_id = $1 LIMIT 1', [id]);
    if (newer) return res.status(409).json({error: 'This question has a newer revision. Resume that version instead.'});
    const limit = await checkCanAddQuestions(req.session.orgId, current.project_id, 1);
    if (limit) return res.status(402).json({error: limit, upgrade: true});
  }

  /**
   * Buyer type and topic are editable now.
   *
   * They were set once when a question was created and never again, so a
   * question imported from Search Console sat unassigned forever and the
   * grouping that makes a large set searchable could not be corrected.
   */
  let personaId;
  if ('personaId' in (req.body || {})) {
    personaId = req.body.personaId === null || req.body.personaId === '' ? null : Number(req.body.personaId);
    if (personaId) {
      const owns = await one(
        `SELECT pe.id FROM personas pe JOIN projects p ON p.id = pe.project_id
         WHERE pe.id = $1 AND p.org_id = $2`,
        [personaId, req.session.orgId]
      );
      if (!owns) return res.status(400).json({ error: 'That buyer type is not on this account' });
    }
  }

  const cluster = typeof req.body?.cluster === 'string' ? req.body.cluster.trim().toLowerCase().slice(0, 40) : null;

  const result = await query(
    `UPDATE prompts SET
       active = COALESCE($2, active),
       persona_id = CASE WHEN $4 THEN $5 ELSE persona_id END,
       cluster = COALESCE($6, cluster)
     WHERE id = $1 AND project_id IN (SELECT id FROM projects WHERE org_id = $3)`,
    [
      id,
      typeof req.body?.active === 'boolean' ? req.body.active : null,
      req.session.orgId,
      personaId !== undefined,
      personaId ?? null,
      cluster || null
    ]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Question not found' });
  res.json({ ok: true });
}));

/**
 * The same change across many questions.
 *
 * A site with a hundred unassigned questions cannot be sorted one row at a
 * time, and a feature nobody can face using is not a feature.
 */
app.patch('/api/projects/:id/prompts/bulk', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  if(typeof req.body?.active==='boolean'){
    const ent=await getEntitlements(req.session.orgId);
    try{return res.json(await setSelectedQuestionStatus({projectId:project.id,orgId:req.session.orgId,ids:req.body.ids,active:req.body.active,limit:ent.plan.questions},pool));}
    catch(error){if(error.status)return res.status(error.status).json({error:error.message,upgrade:error.status===402});throw error;}
  }

  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean).slice(0, 500) : [];
  if (!ids.length) return res.status(400).json({ error: 'Nothing selected' });

  const setPersona = 'personaId' in (req.body || {});
  const personaId = req.body?.personaId ? Number(req.body.personaId) : null;

  if (personaId) {
    const owns = await one('SELECT id FROM personas WHERE id = $1 AND project_id = $2', [personaId, project.id]);
    if (!owns) return res.status(400).json({ error: 'That buyer type is not on this site' });
  }

  const cluster = typeof req.body?.cluster === 'string' ? req.body.cluster.trim().toLowerCase().slice(0, 40) : null;
  if (!setPersona && !cluster) return res.status(400).json({ error: 'Nothing to change' });

  const result = await query(
    `UPDATE prompts SET
       persona_id = CASE WHEN $3 THEN $4 ELSE persona_id END,
       cluster = COALESCE($5, cluster)
     WHERE project_id = $1 AND id = ANY($2::int[])`,
    [project.id, ids, setPersona, personaId, cluster || null]
  );

  res.json({ ok: true, changed: result.rowCount });
}));

app.delete('/api/prompts/:promptId', requireAuth, wrap(async (req, res) => {
  // Read it before it goes, or the change log has nothing to record.
  const before = await one(
    `SELECT p.id, p.text, p.project_id, p.source, pe.name AS persona
     FROM prompts p LEFT JOIN personas pe ON pe.id = p.persona_id
     WHERE p.id = $1 AND p.project_id IN (SELECT id FROM projects WHERE org_id = $2)`,
    [Number(req.params.promptId), req.session.orgId]
  );

  const result = await query(
    'DELETE FROM prompts WHERE id = $1 AND project_id IN (SELECT id FROM projects WHERE org_id = $2)',
    [Number(req.params.promptId), req.session.orgId]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Question not found' });

  if (before) {
    await query(
      `INSERT INTO prompt_events (project_id, prompt_id, event, text, persona, source)
       VALUES ($1,$2,'removed',$3,$4,$5)`,
      [before.project_id, before.id, before.text, before.persona, before.source]
    ).catch(() => {});
  }
  res.json({ ok: true });
}));

app.post('/api/projects/:id/generate-prompts', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const language = req.body?.language ?? (project.language === 'ar' ? 'ar' : 'en');
  if (!['en', 'ar'].includes(language)) return res.status(400).json({ error: 'Choose English or Arabic for site suggestions.' });
  const requestedCount=Math.min(30,Math.max(5,Math.floor(Number(req.body?.count)||20)));
  const ent = await getEntitlements(req.session.orgId);
  const active = await one('SELECT COUNT(*)::int AS n FROM prompts WHERE project_id = $1 AND active', [project.id]);
  const room = ent.plan.questions - active.n;
  if (room <= 0) {
    return res.status(402).json({
      error: `The ${ent.plan.name} plan allows ${ent.plan.questions} active question${ent.plan.questions === 1 ? '' : 's'} per site. Pause one or upgrade to add more.`,
      upgrade: true
    });
  }

  let prompts;
  try {
    prompts = await generatePrompts({
      language,
      brand: project.brand_name,
      domain: project.domain,
      category: project.category,
      market: MARKET_NAMES[project.market] || project.market,
      qualifier: project.qualifier,
      count: requestedCount
    });
  } catch (error) {
    void notifyQuestionPreparationFailure({project,userId:req.session.userId,stage:'Suggest questions',error});
    return res.status(502).json({ error: error.message || 'Could not generate questions. Please try again.' });
  }
  if(!prompts.length){void notifyQuestionPreparationFailure({project,userId:req.session.userId,stage:'Suggest questions',error:{reason:'no_usable_questions'}});return res.status(502).json({error:'No usable questions came back. Add your own questions or try again.'});}
  const existing=await many('SELECT text FROM prompts WHERE project_id=$1',[project.id]);
  return res.json({questions:reviewQuestionItems(prompts,existing),coverage:baselineCoverage(prompts,requestedCount),room,language});
}));

// Preview is read-only. Saving is an explicit, transactional selection.
app.post('/api/projects/:id/prompts/import-preview',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const existing=await many('SELECT text FROM prompts WHERE project_id=$1',[project.id]);
 try{return res.json({questions:reviewQuestionItems(req.body?.items,existing)});}
 catch(error){return res.status(400).json({error:error.message});}
}));
app.post('/api/projects/:id/prompts/import',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const ent=await getEntitlements(req.session.orgId);
 try{return res.json(await importQuestionItems({projectId:project.id,orgId:req.session.orgId,items:req.body?.items,source:req.body?.source,limit:ent.plan.questions},pool));}
 catch(error){if(error.status)return res.status(error.status).json({error:error.message,upgrade:error.status===402});throw error;}
}));

/* ---------------- public demo ---------------- */

function clientIp(req) {
  return hashIp((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip);
}

async function demoInternal(req) {
  if(!req.session?.userId || !req.session?.orgId)return false;
  const row=await one(`SELECT o.internal FROM users u JOIN orgs o ON o.id=u.org_id WHERE u.id=$1 AND o.id=$2`,[req.session.userId,req.session.orgId]);
  return row?.internal === true;
}

app.get('/api/demo/config', (_req, res) => res.json(DEMO_CONFIG));

app.post('/api/demo/scan', wrap(async (req, res) => {
  const ipHash = clientIp(req);
  const limits = await checkLimits(ipHash, {internal:await demoInternal(req)});
  if (!limits.ok) return res.status(429).json({ error: limits.reason });

  await demoMilestone(req,'started',req.body?.domain);
  const result = await proposeQuestions(req.body?.domain);
  if (!result.ok) return res.status(422).json(result);
  res.json({ ...result, remaining: limits.remaining });
}));

app.post('/api/demo/run', wrap(async (req, res) => {
  const ipHash = clientIp(req);
  const limits = await checkLimits(ipHash, {internal:await demoInternal(req)});
  if (!limits.ok) return res.status(429).json({ error: limits.reason });

  const { domain, brandName, question, token, market, source } = req.body || {};
  if (!domain || !brandName || !question || !token) {
    return res.status(400).json({ error: 'Scan a site first.' });
  }

  const result = await runDemo({
    domain, brandName, question, token, market, ipHash,
    source: String(source || '').slice(0, 40) || null
  });
  if (!result.ok) return res.status(422).json(result);

  await demoMilestone(req,'result');

  // Not for a cached repeat: the same link doing the rounds is not a new lead.
  if (!result.cached && result.status !== 'inconclusive') {
    notifyTrial({
      domain, brandName, question,
      rate: result.rate, runs: result.runs, mentions: result.mentions, engine: result.engine,
      source: String(source || '').slice(0, 40) || null
    });
  }

  res.json({ ...result, remaining: limits.remaining === null ? null : Math.max(0, limits.remaining - 1) });
}));

app.post('/api/demo/lead', wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  await query(
    'INSERT INTO demo_leads (email, domain) VALUES ($1,$2) ON CONFLICT (email, domain) DO NOTHING',
    [email, String(req.body?.domain || '').slice(0, 200) || null]
  );
  res.json({ ok: true });
}));

/* ---------------- billing ---------------- */

app.get('/api/engines', (_req, res) => {
  res.json(ENGINE_IDS.map((id) => ({ id, ...ENGINES[id], model: undefined, path: undefined })));
});

app.get('/api/plans', (_req, res) => {
  res.json({ plans: PLAN_ORDER.map((id) => PLANS[id]), stripeEnabled });
});

app.get('/api/billing', requireAuth, wrap(async (req, res) => {
  const e = await getEntitlements(req.session.orgId);
  res.json({ ...e, stripeEnabled });
}));

app.post('/api/billing/checkout', requireAuth, wrap(async (req, res) => {
  const { plan, interval } = req.body || {};
  if (!PLANS[plan] || plan === 'free') return res.status(400).json({ error: 'Choose a paid plan' });
  const user = await one('SELECT email FROM users WHERE id = $1', [req.session.userId]);
  try {
    const session = await createCheckoutSession({
      orgId: req.session.orgId,
      email: user.email,
      planId: plan,
      interval: interval === 'year' ? 'year' : 'month',
      origin: `${req.protocol}://${req.get('host')}`
    });
    res.json({ url: session.url });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

app.post('/api/billing/portal', requireAuth, wrap(async (req, res) => {
  try {
    const session = await createPortalSession({
      orgId: req.session.orgId,
      origin: `${req.protocol}://${req.get('host')}`
    });
    res.json({ url: session.url });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

/* ---------------- actions ---------------- */

/**
 * In-memory progress for a running cycle. Losing this on restart is fine:
 * the run itself is recorded in the database, and the client falls back to
 * simply reloading if the status disappears.
 */
const cycles = new Map();

app.get('/api/projects/:id/cycle-status', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const memory=cycles.get(project.id);
  if(memory)return res.json(memory);
  const state=await projectMeasurementState(pool,project);
  const latest=state.latest;
  if(latest?.status==='running') {
   // No in-memory worker. The database lock distinguishes another worker from interruption.
   const {lockMeasurements}=await import('./lib/measurement-batches.js');
   try {const release=await lockMeasurements(project.id);await release();
    return res.json({phase:'partial',error:'Collection was interrupted. Saved answers are retained. Open the measurement to recover unresolved checks.',measurementId:latest.id});
   } catch(err) {if(!/already running/.test(err.message))throw err;}
   return res.json({phase:'asking',done:latest.retained,total:latest.planned,measurementId:latest.id,startedAt:new Date(latest.startedAt).getTime()});
  }
  res.json(latest?.provisional?{phase:'partial',measurementId:latest.id,summary:{coverage:latest,partial:true}}:{phase:'idle'});
}));

/** How much a run would cover, so the choice is made with the numbers visible. */
app.get('/api/projects/:id/run-scope', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const location = await measurementLocation(project);
  if (!location.ok) return res.status(422).json(location);


  const panel = await many('SELECT * FROM prompts WHERE project_id = $1 AND active ORDER BY id', [project.id]);
  const waiting = await many(`SELECT p.* FROM prompts p WHERE p.project_id = $1 AND p.active
    AND NOT EXISTS (SELECT 1 FROM reporting_runs r WHERE r.project_id = $1 AND r.prompt_id = p.id AND r.ok)
    ORDER BY p.id`, [project.id]);
  const scope = configuredRunScope(project, panel);
  const unrunScope = configuredRunScope(project, waiting);
  const all = panel.length, unrun = waiting.length;

  const engineList = scope.engines;
  const engines = engineList.length;
  const runs = scope.runs;
  const latest = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]))?.d;

  /**
   * Price both options with the same arithmetic the cycle's cost cap will
   * apply: this project's last-cycle per-engine actuals, the chosen model's
   * measured price where one is set, a pessimistic default where there is
   * no history. The menu quoting one number and the cap enforcing another
   * would make the refusal look like a malfunction.
   */
  const priced = await many(
    `SELECT engine, AVG(cost_usd)::float AS per FROM reporting_runs
     WHERE project_id = $1 AND cost_usd > 0
       AND cycle_date = (SELECT MAX(cycle_date) FROM reporting_runs WHERE project_id = $1 AND cost_usd > 0)
     GROUP BY engine`, [project.id]);
  const mp = await many(
    `SELECT engine, model, AVG(cost_usd)::float AS per FROM runs
     WHERE cost_usd > 0 AND model IS NOT NULL
     GROUP BY engine, model HAVING COUNT(*) >= 5`, []);
  const perCall = estimateEngineCosts(engineList, ENGINES, project.models || {}, priced, mp);
  const perQuestion = runs * engineList.reduce((sum, e) => sum + (perCall.get(e) ?? 0.03), 0);

  const samples = [];
  if (!project.quick_start || (await getEntitlements(req.session.orgId)).advanced) {
    const choices = [...(runs > 1 && engines > 1 ? ['each-once'] : []), ...engineList];
    for (const sample of choices) {
      const sampled = projectForSample(project, sample);
      const full = configuredRunScope(sampled, panel);
      if (full.checks >= scope.checks) continue;
      const unit = full.engines.reduce((sum, engine) => sum + perCall.get(engine), 0);
      samples.push({sample, engines:full.engines, runs:1, fingerprint:full.fingerprint,
        unrunFingerprint:configuredRunScope(sampled, waiting).fingerprint,
        checksAll:full.checks, checksUnrun:waiting.length*full.engines.length,
        costAll:all*unit, costUnrun:waiting.length*unit});
    }
  }
  res.json({
    samples,
    scope, unrunScope,
    all,
    unrun,
    checksAll: all * engines * runs,
    checksUnrun: unrun * engines * runs,
    costAll: all * perQuestion,
    costUnrun: unrun * perQuestion,
    costMeasured: priced.length > 0,
    perEngineCosts: Object.fromEntries(perCall),
    defaultPerCall: 0.03,
    // A partial run joins this cycle rather than starting a new one.
    joinsCycle: latest
  });
}));

app.post('/api/projects/:id/run', requireAuth, wrap(async (req, res) => {
  let project = await assertProject(req, res);
  if (!project) return;
  const location = await measurementLocation(project);
  if (!location.ok) return res.status(422).json(location);


  const runEntitlements=await getEntitlements(req.session.orgId);
  if(project.quick_start && !runEntitlements.advanced){
    const count=await one('SELECT COUNT(*)::int AS n FROM prompts WHERE project_id=$1 AND active',[project.id]);
    if(count.n!==20)return res.status(422).json({error:'Review and save 20 buyer questions before running Quick Start.'});
  }
  const sample = req.body?.sample;
  if (sample != null) {
    if (!req.body?.confirmedScope || (project.quick_start && !runEntitlements.advanced))
      return res.status(422).json({error:'This run option is unavailable. Review the measurement again.'});
    project = projectForSample(project, sample);
    if (!project) return res.status(422).json({error:'The selected engine is no longer available.'});
  }
  const only = req.body?.only === 'unrun' ? 'unrun' : null;

  const panel = await many(only === 'unrun'
    ? `SELECT p.* FROM prompts p WHERE p.project_id=$1 AND p.active
       AND NOT EXISTS(SELECT 1 FROM reporting_runs r WHERE r.project_id=$1 AND r.prompt_id=p.id AND r.ok) ORDER BY p.id`
    : 'SELECT * FROM prompts WHERE project_id=$1 AND active ORDER BY id', [project.id]);
  const launchScope = configuredRunScope(project, panel);
  const budget = await budgetForCycle(req.session.orgId, {
    questions: panel.length,
    engines: project.engines?.length ? project.engines : ['chatgpt'],
    runs: project.runs_per_cycle
  });

  const scopeError = runScopeProblem(launchScope, budget, req.body?.confirmedScope);
  if (scopeError) return res.status(409).json({error: scopeError, code: 'RUN_SCOPE_REVIEW_REQUIRED'});

  if (['starting','asking','thinking'].includes(cycles.get(project.id)?.phase)) {
    return res.status(409).json({ error: 'A cycle is already running for this site.' });
  }

  const scanStartedAt=new Date();
  cycles.set(project.id, { phase: 'starting', done: 0, total: budget.maxCalls, startedAt: Date.now() });

  res.json({
    ok: true,
    started: true,
    mock: MOCK,
    calls: budget.maxCalls,
    estimateUsd: budget.estimateUsd,
    trimmed: budget.trimmed
  });

  runCycleForProject(project.id, {
    only,
    confirmedScope: launchScope.fingerprint,
    sample,
    onProgress: (p) => {
      const prev = cycles.get(project.id) || {};
      cycles.set(project.id, { ...prev, ...p, total: p.total ?? prev.total });
    }
  })
    .then(async (summary) => {
      if(summary.blocked){cycles.set(project.id,{phase:'failed',error:summary.reason});return;}
      cycles.set(project.id, { phase: summary.partial?'partial':'done', done: summary.runs, total: summary.runs, summary, finishedAt: Date.now() });
      if(summary.partial)return;
      try{const {completionEmail}=await import('./lib/quick-start-controls.js');await completionEmail(project,scanStartedAt,{many,query});}catch(e){console.error('Report completion email failed:',e.message);}
    })
    .catch((err) => {
      console.error('cycle failed:', err);
      cycles.set(project.id, { phase: 'failed', error: err.code === 'MEASUREMENT_LOCATION_REQUIRED' ? err.message : 'The cycle did not finish. Try again in a moment.' });
    });
}));

/**
 * Run every site on the account. Sites already mid-cycle are skipped rather
 * than queued twice, and each still passes its own plan and budget check.
 */
app.post('/api/run-all', requireAuth, wrap(async (req, res) => {
  const projects = await many('SELECT id, name FROM projects WHERE org_id = $1 ORDER BY id', [req.session.orgId]);
  const started = [];
  const skipped = [];

  for (const p of projects) {
    const phase = cycles.get(p.id)?.phase;
    if (phase === 'starting' || phase === 'asking' || phase === 'thinking') {
      skipped.push({ name: p.name, reason: 'already running' });
      continue;
    }

    const active = await one('SELECT COUNT(*)::int AS n FROM prompts WHERE project_id = $1 AND active', [p.id]);
    if (!active.n) {
      skipped.push({ name: p.name, reason: 'no active questions' });
      continue;
    }

    const project = await one('SELECT * FROM projects WHERE id = $1', [p.id]);
    const location = await measurementLocation(project);
    if (!location.ok) { skipped.push({ name: p.name, reason: location.error }); continue; }
    const budget = await budgetForCycle(req.session.orgId, {
      questions: active.n,
      engines: project.engines?.length ? project.engines : ['chatgpt'],
      runs: project.runs_per_cycle
    });
    if (!budget.ok) {
      skipped.push({ name: p.name, reason: 'allowance used up' });
      continue;
    }

    const panel = await many('SELECT * FROM prompts WHERE project_id=$1 AND active ORDER BY id',[p.id]);
    const launchScope = configuredRunScope(project,panel);
    const scopeError = !req.body?.confirmedScopes?.[p.id]
      ? 'Review the account-wide measurement scope before starting.'
      : runScopeProblem(launchScope,budget,req.body.confirmedScopes[p.id]);
    if(scopeError){skipped.push({name:p.name,reason:scopeError});continue;}
    if(['starting','asking','thinking'].includes(cycles.get(p.id)?.phase)){
      skipped.push({name:p.name,reason:'already running'});continue;
    }
    cycles.set(p.id, { phase: 'starting', done: 0, total: budget.maxCalls, startedAt: Date.now() });
    started.push({ id: p.id, name: p.name, calls: budget.maxCalls });

    runCycleForProject(p.id, {
      confirmedScope: launchScope.fingerprint,
      onProgress: (pr) => {
        const prev = cycles.get(p.id) || {};
        cycles.set(p.id, { ...prev, ...pr, total: pr.total ?? prev.total });
      }
    })
      .then((summary) => cycles.set(p.id, summary.blocked ? {phase:'failed',error:summary.reason} : { phase: summary.partial?'partial':'done', done: summary.runs, total: summary.runs, summary, finishedAt: Date.now() }))
      .catch((err) => {
        console.error('cycle failed:', err);
        cycles.set(p.id, { phase: 'failed', error: err.code === 'MEASUREMENT_LOCATION_REQUIRED' ? err.message : 'The cycle did not finish.' });
      });
  }

  res.json({ ok: true, started, skipped });
}));

const actionPreparations = new Map();
app.get('/api/projects/:id/rebuild-status', requireAuth, wrap(async(req,res)=>{
  const project=await assertProject(req,res);if(!project)return;
  res.json(actionPreparations.get(project.id)||{phase:'idle'});
}));
app.post('/api/projects/:id/rebuild', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  if(actionPreparations.get(project.id)?.phase==='running')return res.status(202).json({ok:true,...actionPreparations.get(project.id)});
  const org=await one('SELECT internal FROM orgs WHERE id=$1',[project.org_id]);
  if(!org?.internal&&!(await verifiedEnough(project.org_id)))return res.status(403).json({error:'Confirm your email before preparing AI suggestions.'});
  actionPreparations.set(project.id,{phase:'running',done:0,total:null,grounded:0,startedAt:Date.now()});
  void (async()=>{
    const recs=await buildRecommendations(project.id,{refreshActionPlans:req.body?.refreshActions===true,
      onActionProgress:progress=>actionPreparations.set(project.id,{...actionPreparations.get(project.id),...progress})});
    await persistRecommendations(project.id,recs);
    actionPreparations.set(project.id,{...actionPreparations.get(project.id),phase:'done',count:recs.length,finishedAt:Date.now()});
  })().catch(error=>{
    console.error('Action preparation failed:',error.message);
    actionPreparations.set(project.id,{...actionPreparations.get(project.id),phase:'failed',error:'Preparation stopped. Saved batches are kept. Try again to continue.',finishedAt:Date.now()});
  });
  res.status(202).json({ok:true,...actionPreparations.get(project.id)});
}));

/**
 * The answers behind one question's verdict.
 *
 * A percentage nobody can check is a claim. This returns what each engine
 * actually said, so a disputed "not named" can be settled by reading it.
 */
app.get('/api/prompts/:promptId/answers', requireAuth, wrap(async (req, res) => {
  const prompt = await one(
    `SELECT p.id, p.text, p.project_id, pr.domain FROM prompts p JOIN projects pr ON pr.id = p.project_id
     WHERE p.id = $1 AND pr.org_id = $2`,
    [Number(req.params.promptId), req.session.orgId]
  );
  if (!prompt) return res.status(404).json({ error: 'Not found' });

  const cycle = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE prompt_id = $1 AND project_id=$2', [prompt.id,prompt.project_id]))?.d;
  if (!cycle) return res.json({ prompt: prompt.text, runs: [] });

  /**
   * One row per stored answer, not one per tracked brand.
   *
   * This left-joined every mention on the run and put the `kind = 'owned'`
   * test on the entities join. On a LEFT JOIN that only blanks the brand
   * name; it does not drop the row. So each answer came back once per tracked
   * firm - the same text repeated, carrying our verdict on one copy and a
   * rival's on the others, which read as the product contradicting itself.
   *
   * Scoped to the same owned entity the Questions list uses, so the verdict
   * here can never disagree with the row the reader clicked to get here.
   */
  const runs = await many(
    `SELECT r.id, r.engine, r.model, r.run_index, r.response_text, r.ok, r.error,
            (to_jsonb(r)->>'max_output_tokens')::int AS max_output_tokens,
            (to_jsonb(r)->>'no_overview')::boolean AS no_overview, to_jsonb(r)->'quality_review' AS quality_review,
            m.mentioned, m.ordinal, m.snippet, e.name AS brand,
            ROW_NUMBER() OVER (PARTITION BY r.engine ORDER BY r.run_index, r.id)::int AS sample,
            COUNT(*) OVER (PARTITION BY r.engine)::int AS samples
     FROM reporting_runs r
     LEFT JOIN mentions m ON m.run_id = r.id
       AND m.entity_id = (SELECT id FROM entities
                          WHERE project_id = $3 AND kind = 'owned'
                          ORDER BY id LIMIT 1)
     LEFT JOIN entities e ON e.id = m.entity_id
     WHERE r.prompt_id = $1 AND r.cycle_date = $2 AND r.project_id=$3
     ORDER BY r.engine, r.run_index`,
    [prompt.id, cycle, prompt.project_id]
  );

  const ceiling = Number(process.env.MAX_OUTPUT_TOKENS || 2000);
  const measurement = await one('SELECT id, started_at FROM published_measurements WHERE project_id=$1 AND cycle_date=$2', [prompt.project_id, cycle]);
  const domainKey = value => String(value || '').replace(/^www\./, '').toLowerCase();

  /**
   * The full address of every source, per answer.
   *
   * The panel is the evidence view, and a domain is not evidence: hsbc.ae
   * could be a mortgage calculator or a wealth report, and the reader cannot
   * open a domain to check which. The url column has been stored all along;
   * it was simply never returned here.
   */
  const cites = runs.length
    ? await many(
        `SELECT run_id, domain, url FROM citations WHERE run_id = ANY($1) ORDER BY id`,
        [runs.map((r) => r.id)]
      )
    : [];
  const citesByRun = new Map();
  for (const c of cites) {
    if (!citesByRun.has(c.run_id)) citesByRun.set(c.run_id, []);
    citesByRun.get(c.run_id).push({ domain: c.domain, url: c.url, owned: domainKey(c.domain) === domainKey(prompt.domain) });
  }

  res.json({
    prompt: prompt.text,
    cycle,
    projectId: prompt.project_id,
    measurement,
    runs: runs.map((r) => ({
      citations: citesByRun.get(r.id) || [],
      ...r,
      cited: r.ok && hasAnswerText(r.response_text) && r.mentioned != null
        ? (citesByRun.get(r.id) || []).some(c => c.owned) : null,
      // A failed call, or an answer stored before the brand was tracked, has
      // no mention row at all. That is not the same as looking and finding
      // nothing, and must not be shown as "not named".
      measured: r.ok && hasAnswerText(r.response_text) && r.mentioned != null,
      unmeasuredReason: unmeasuredReason(r),
      // If the answer stopped at the ceiling, "not named" may only mean the
      // brand was in the part that never arrived.
      truncated: possibleTruncation(r, ceiling)
    }))
  });
}));

/**
 * Ask one question again.
 *
 * For when a stored answer disagrees with what the engine plainly says on a
 * manual check. Cheap enough not to need a preview, but it still counts
 * against the allowance, so it is checked like anything else.
 */
/**
 * The brief that wins this answer, as pastable text.
 *
 * Deterministic and free: no model is called, so two requests for the same
 * question produce the same brief and generating one costs nothing. All the
 * specificity comes from measurement the project already paid for - the
 * engines' verdicts and the exact pages cited instead of the brand.
 */
/**
 * Where the money goes, and what turning each part off would save.
 *
 * The header showed one total after the fact. Nothing connected the figure
 * to its causes, and nothing let the person act on it: the levers existed
 * (engines, questions, runs) but lived three screens from the number they
 * move. This returns last cycle's spend split by engine and by question
 * intent, each with its named rate beside its cost, because "problem
 * questions cost $2.10 a cycle and were named in 2% of answers" is a
 * decision, while "$21.10" is only a fact.
 */
app.get('/api/projects/:id/spend', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req);
  if (!project) return res.status(404).json({ error: 'Not found' });

  const owned = await one("SELECT id FROM entities WHERE project_id = $1 AND kind = 'owned' ORDER BY id LIMIT 1", [project.id]);
  const cycle = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]))?.d;

  const byEngine = cycle ? await many(
    `SELECT r.engine,
            COUNT(*)::int AS calls,
            COALESCE(SUM(r.cost_usd),0)::float AS spend,
            COUNT(*) FILTER (WHERE m.mentioned)::int AS named,
            COUNT(m.run_id)::int AS measured
     FROM reporting_runs r
     LEFT JOIN mentions m ON m.run_id = r.id AND m.entity_id = $2
     WHERE r.project_id = $1 AND r.cycle_date = $3
     GROUP BY r.engine ORDER BY spend DESC`,
    [project.id, owned?.id || -1, cycle]
  ) : [];

  const byIntent = cycle ? await many(
    `SELECT p.intent,
            COUNT(DISTINCT p.id) FILTER (WHERE p.active)::int AS active_questions,
            COUNT(DISTINCT p.id)::int AS questions,
            COUNT(r.id)::int AS calls,
            COALESCE(SUM(r.cost_usd),0)::float AS spend,
            COUNT(*) FILTER (WHERE m.mentioned)::int AS named,
            COUNT(m.run_id)::int AS measured
     FROM prompts p
     LEFT JOIN reporting_runs r ON r.prompt_id = p.id AND r.cycle_date = $3
     LEFT JOIN mentions m ON m.run_id = r.id AND m.entity_id = $2
     WHERE p.project_id = $1
     GROUP BY p.intent ORDER BY spend DESC`,
    [project.id, owned?.id || -1, cycle]
  ) : [];

  const pricing = await engineCosts(req.session.orgId);

  /**
   * Every model on offer per LLM engine, with its measured price where one
   * exists. Provider pricing is the same for every org, so the average is
   * taken across all stored runs; five sightings is the bar for calling a
   * price measured rather than guessed. Unmeasured models are still offered
   * but say so - the cycle cost cap is the backstop for the first run of an
   * unpriced choice.
   */
  const { ENGINES: DF, ENGINE_IDS: DF_IDS, listModels, resolveModel, tierOf } = await import('./lib/dataforseo.js');
  const modelPrices = await many(
    `SELECT engine, model, AVG(cost_usd)::float AS per, COUNT(*)::int AS n
     FROM runs WHERE cost_usd > 0 AND model IS NOT NULL
     GROUP BY engine, model HAVING COUNT(*) >= 5`, []
  );
  const priceFor = (eng, name) => modelPrices.find((m) => m.engine === eng && (m.model.startsWith(name) || name.startsWith(m.model)));

  const models = {};
  for (const id of DF_IDS) {
    if (DF[id].kind !== 'llm') continue;
    try {
      const list = await listModels(id);
      const current = await resolveModel(id, DF[id], (project.models || {})[id] || null);
      models[id] = {
        current,
        chosen: (project.models || {})[id] || null,
        options: list.filter((m) => m.web_search_supported).map((m) => {
          const hit = priceFor(id, m.model_name);
          return {
            name: m.model_name,
            tier: ['small', 'largest', 'standard'][tierOf(m.model_name)] || 'standard',
            perCall: hit ? hit.per : null,
            n: hit ? hit.n : 0
          };
        }).sort((a, b) => (a.perCall ?? 99) - (b.perCall ?? 99))
      };
    } catch { models[id] = { current: null, chosen: (project.models || {})[id] || null, options: [] }; }
  }

  res.json({
    models,
    cycle,
    engines: byEngine.map((e) => ({
      ...e,
      enabled: (project.engines || []).includes(e.engine),
      perCall: pricing.costs?.[e.engine] ?? (e.calls ? e.spend / e.calls : 0)
    })),
    intents: byIntent,
    enabledEngines: project.engines || [],
    runsPerCycle: project.runs_per_cycle,
    perCall: pricing.costs || {},
    cap: (await getEntitlements(req.session.orgId)).cycleSpendCap
  });
}));

/**
 * Pause or resume every question of one intent, as one deliberate act.
 *
 * The audit found problem-intent questions named in 2% of answers while
 * costing the same per call as everything else. Acting on that finding
 * meant selecting hundreds of rows by hand, so nobody did.
 */
/**
 * Choose which model answers for one engine on this project.
 *
 * Sending null returns the engine to the default (the environment pin, then
 * scoring). The tier travels with every option so that a plan can later
 * restrict which tiers are selectable - the structure for gating exists now,
 * the enforcement deliberately does not.
 */
app.patch('/api/projects/:id/models', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { engine, model } = req.body || {};
  const { ENGINES: CFG } = await import('./lib/dataforseo.js');
  if (!CFG[engine] || CFG[engine].kind !== 'llm') {
    return res.status(400).json({ error: 'Model choice applies to the LLM engines only' });
  }
  if (model !== null && (typeof model !== 'string' || !model.trim())) {
    return res.status(400).json({ error: 'Send a model name, or null for the default' });
  }
  const models = { ...(project.models || {}) };
  if (model === null) delete models[engine];
  else models[engine] = model.trim();
  await query('UPDATE projects SET models = $2 WHERE id = $1', [project.id, JSON.stringify(models)]);
  res.json({ ok: true, models });
}));

app.patch('/api/projects/:id/intents', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const { intent, active } = req.body || {};
  if (typeof intent !== 'string' || typeof active !== 'boolean') {
    return res.status(400).json({ error: 'Send intent and active' });
  }
  const out = await many(
    `UPDATE prompts SET active = $3 WHERE project_id = $1 AND intent = $2 RETURNING id`,
    [project.id, intent, active]
  );
  res.json({ ok: true, changed: out.length, active });
}));

app.get('/api/prompts/:promptId/brief', requireAuth, wrap(async (req, res) => {
  const prompt = await one(
    `SELECT p.*, per.name AS persona_name
     FROM prompts p
     JOIN projects pr ON pr.id = p.project_id
     LEFT JOIN personas per ON per.id = p.persona_id
     WHERE p.id = $1 AND pr.org_id = $2`,
    [Number(req.params.promptId), req.session.orgId]
  );
  if (!prompt) return res.status(404).json({ error: 'Not found' });

  const project = await one('SELECT * FROM projects WHERE id = $1', [prompt.project_id]);
  const owned = await one(
    "SELECT id FROM entities WHERE project_id = $1 AND kind = 'owned' ORDER BY id LIMIT 1",
    [project.id]
  );

  const cycle = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE prompt_id = $1', [prompt.id]))?.d;

  const { ENGINES: DF_ENGINES } = await import('./lib/dataforseo.js');

  let engines = [];
  if (cycle && owned) {
    const rows = await many(
      `SELECT r.id, r.engine, m.mentioned, r.response_text
       FROM reporting_runs r
       LEFT JOIN mentions m ON m.run_id = r.id AND m.entity_id = $3
       WHERE r.prompt_id = $1 AND r.cycle_date = $2 AND r.ok
       ORDER BY r.engine, r.run_index`,
      [prompt.id, cycle, owned.id]
    );
    const cites = rows.length
      ? await many(`SELECT run_id, domain, url FROM citations c WHERE ${nonGotoSql} AND run_id = ANY($1) ORDER BY id`, [rows.map((r) => r.id)])
      : [];
    const byRun = new Map();
    for (const c of cites) {
      if (!byRun.has(c.run_id)) byRun.set(c.run_id, []);
      byRun.get(c.run_id).push(c);
    }
    // One line per engine: several samples collapse to "named anywhere",
    // and their citations merge, because the brief needs who owns the
    // answer, not the sampling detail.
    const byEngine = new Map();
    for (const r of rows) {
      const e = byEngine.get(r.engine) || { named: false, measured: false, urls: new Map(), answer: null };
      if (!e.answer && r.response_text) e.answer = r.response_text.slice(0, 400);
      if (r.mentioned !== null) e.measured = true;
      if (r.mentioned) e.named = true;
      for (const c of byRun.get(r.id) || []) e.urls.set(c.url || c.domain, c);
      byEngine.set(r.engine, e);
    }
    engines = [...byEngine].map(([engine, e]) => ({
      label: DF_ENGINES[engine]?.label || engine,
      named: e.named,
      measured: e.measured,
      answer: e.answer,
      citations: [...e.urls.values()]
    }));
  }

  const siblings = await many(
    `SELECT text FROM prompts
     WHERE project_id = $1 AND cluster = $2 AND id <> $3 AND active
     ORDER BY id LIMIT 5`,
    [project.id, prompt.cluster, prompt.id]
  );

  const { buildBrief } = await import('./lib/brief.js');
  res.type('text/plain').send(buildBrief({
    project,
    prompt,
    persona: prompt.persona_name,
    engines,
    siblings
  }));
}));

app.post('/api/prompts/:promptId/reask', requireAuth, wrap(async (req, res) => {
  const prompt = await one(
    `SELECT p.id, p.project_id, pr.engines AS project_engines
     FROM prompts p JOIN projects pr ON pr.id = p.project_id
     WHERE p.id = $1 AND pr.org_id = $2`,
    [Number(req.params.promptId), req.session.orgId]
  );
  if (!prompt) return res.status(404).json({ error: 'Question not found' });
  const attempt=await one(`SELECT id,status FROM measurement_batches WHERE project_id=$1 AND purpose='monitoring'
   AND (status='completed' OR status='running' OR jsonb_array_length(COALESCE(collection_plan,'[]'::jsonb))>0)
   ORDER BY started_at DESC,id DESC LIMIT 1`,[prompt.project_id]);
  if(attempt && attempt.status!=='completed')return res.status(409).json({error:attempt.status==='running'?'A measurement is still running.':`Measurement #${attempt.id} is incomplete. Use “Retry failed or missing checks” in its archive to retain successful answers and recover only its gaps.`,recoveryUrl:`/api/projects/${prompt.project_id}/measurements/${attempt.id}`});

  /**
   * No engine named means ask them all, which is what the button does - and
   * that path passed undefined into the budget check, which sliced it and
   * threw. "Ask again now" for every engine has 500ed since this check was
   * added; only the single-engine re-ask ever worked. The budget now counts
   * the project's real engine list, so the charge estimate is honest too.
   */
  const engine = typeof req.body?.engine === 'string' ? req.body.engine : null;
  const budget = await budgetForCycle(req.session.orgId, {
    questions: 1,
    engines: engine ? [engine] : (prompt.project_engines || []),
    runs: 1
  });
  if (!budget.ok) return res.status(402).json({ error: budget.reason, upgrade: true });

  const { reaskPrompt } = await import('./jobs/runCycle.js');
  try {
    res.json(await reaskPrompt(prompt.id, { engine }));
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
}));

/**
 * Questions being asked more than once under different buyer types.
 *
 * Each persona's version is stored with its descriptor prefixed, so the rows
 * differ and the uniqueness constraint never fires. The duplication only
 * shows up when somebody reads the list.
 */
app.get('/api/projects/:id/duplicate-questions', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const { baseQuestion } = await import('./lib/personas.js');
  const personas = await many('SELECT id, name, descriptor FROM personas WHERE project_id = $1', [project.id]);
  const prompts = await many(
    `SELECT p.id, p.text, p.active, pe.name AS persona
     FROM prompts p LEFT JOIN personas pe ON pe.id = p.persona_id
     WHERE p.project_id = $1 ORDER BY p.id`,
    [project.id]
  );

  const groups = new Map();
  for (const p of prompts) {
    const base = baseQuestion(p.text, personas).toLowerCase().trim();
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(p);
  }

  const dupes = [...groups.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([base, rows]) => ({
      question: rows[0].text,
      base,
      copies: rows.map((r) => ({ id: r.id, persona: r.persona || 'asked plainly', active: r.active }))
    }))
    .sort((a, b) => b.copies.length - a.copies.length);

  res.json({
    duplicates: dupes,
    wasted: dupes.reduce((n, d) => n + d.copies.length - 1, 0)
  });
}));

/**
 * Why a given audience cannot see you.
 *
 * The score says which buyer is missing you; this says what is in the way,
 * which is the difference between a measurement and a brief.
 */
app.get('/api/projects/:id/persona-gap/:personaId', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const raw = req.params.personaId;
  const personaId = raw === 'none' ? null : Number(raw);

  if (personaId) {
    const owns = await one('SELECT id FROM personas WHERE id = $1 AND project_id = $2', [personaId, project.id]);
    if (!owns) return res.status(404).json({ error: 'Not found' });
  }

  const { personaGap } = await import('./lib/personas.js');
  res.json((await personaGap(project.id, personaId)) || { brief: 'Nothing measured yet.' });
}));

/** Visibility by buyer type, for the app rather than the report. */
app.get('/api/projects/:id/by-persona', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const cycle = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]))?.d;
  if (!cycle) return res.json({ rows: [] });

  const rows = await many(
    `SELECT COALESCE(pe.name, 'Asked plainly') AS persona, pe.id AS persona_id,
            COUNT(DISTINCT p.id)::int AS questions,
            COUNT(*) FILTER (WHERE m.mentioned)::float / NULLIF(COUNT(*), 0) AS rate,
            AVG(m.ordinal) FILTER (WHERE m.mentioned)::float AS avg_position
     FROM reporting_runs r
     JOIN prompts p ON p.id = r.prompt_id
     LEFT JOIN personas pe ON pe.id = p.persona_id
     JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
     WHERE r.project_id = $1 AND r.ok AND r.cycle_date = $2
     GROUP BY pe.id, pe.name
     HAVING COUNT(*) > 0
     ORDER BY 4 DESC NULLS LAST`,
    [project.id, cycle]
  );

  res.json({ rows, cycle });
}));

/* ---------------- page checks ---------------- */

app.get('/api/projects/:id/page-checks', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const { readPageChecks } = await import('./lib/pagecheck.js');
  res.json((await readPageChecks(project.id)) || { total: 0 });
}));

/**
 * Cost is stated before anything runs. An AI Overview call is about a tenth
 * the price of a chat engine call, so this is cheap, but cheap is not free
 * and the person clicking should know the number.
 */
app.get('/api/projects/:id/page-checks/preview', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  /**
   * Both halves have to be there. Checking only for the property let a
   * project with a chosen property and no working token throw inside the
   * Google client, where it became a generic 500 with nothing to act on.
   */
  if (!gscAuth(project).connected) {
    return res.status(400).json({ error: 'Google is not connected for this site yet.', fix: 'connect' });
  }
  if (!project.gsc_site_url) {
    return res.status(400).json({ error: 'Choose a Search Console property first.', fix: 'gsc' });
  }

  const { fetchPageQueries } = await import('./lib/pagecheck.js');
  let rows;
  try {
    rows = await fetchPageQueries(project, {
      limit: Math.min(Number(req.query.limit) || 5000, 5000),
      days: Math.min(Number(req.query.days) || 90, 480),
      // One impression is a real impression. Anything higher is the customer
      // saying they do not care about the tail, not us deciding for them.
      minImpressions: Math.max(Number(req.query.min) || 1, 1),
      path: String(req.query.path || '').slice(0, 200)
    });
  } catch (err) {
    // Google's own words are more use than ours, and the fix differs by cause.
    const msg = String(err.message || err);
    return res.status(400).json({
      error: /not connected/i.test(msg)
        ? 'The Google connection for this site is no longer valid. Reconnecting takes one screen.'
        : `Search Console would not return data: ${msg}`,
      fix: /not connected|invalid|401|403/i.test(msg) ? 'connect' : null
    });
  }
  // Everything, grouped by the page that earns it, with branded searches
  // flagged. The caller decides; the server does not pre-trim the list.
  const byPage = new Map();
  for (const r of rows) {
    const key = r.page || 'unknown';
    if (!byPage.has(key)) byPage.set(key, { page: key, impressions: 0, queries: [] });
    const g = byPage.get(key);
    g.impressions += r.impressions;
    g.queries.push(r);
  }

  const { sectionsFrom } = await import('./lib/pagecheck.js');

  res.json({
    queries: rows.length,
    branded: rows.filter((r) => r.branded).length,
    costPerQuery: 0.0025,
    // The site's own folders, so nobody has to guess at the shape of their
    // own URLs or work from an example taken from someone else's site.
    sections: sectionsFrom(rows),
    path: req.query.path || '',
    days: Number(req.query.days) || 90,
    minImpressions: Math.max(Number(req.query.min) || 1, 1),
    pages: [...byPage.values()].sort((a, b) => b.impressions - a.impressions)
  });
}));

app.post('/api/projects/:id/page-checks/run', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  if (!gscAuth(project).connected) {
    return res.status(400).json({ error: 'Google is not connected for this site yet.', fix: 'connect' });
  }
  if (!project.gsc_site_url) {
    return res.status(400).json({ error: 'Choose a Search Console property first.', fix: 'gsc' });
  }

  const { runPageChecks } = await import('./lib/pagecheck.js');
  const limit = Math.min(Number(req.body?.limit) || 50, 250);
  const queries = Array.isArray(req.body?.queries) ? req.body.queries.slice(0, 250) : null;
  try {
    res.json(await runPageChecks(project.id, { limit, queries }));
  } catch (err) {
    const msg = String(err.message || err);
    res.status(400).json({
      error: /not connected/i.test(msg)
        ? 'The Google connection for this site is no longer valid. Reconnecting takes one screen.'
        : `The check could not run: ${msg}`,
      fix: /not connected|invalid|401|403/i.test(msg) ? 'connect' : null
    });
  }
}));

/* ---------------- aggregated report ---------------- */

app.get('/api/projects/:id/measurements', requireAuth, wrap(async (req,res) => {
 const project=await assertProject(req,res); if(!project) return;
 const batches=await many('SELECT * FROM measurement_batches WHERE project_id=$1 ORDER BY started_at DESC,id DESC',[project.id]);
 const {archiveHtml}=await import('./lib/measurement-archive.js');
 res.type('html').send(archiveHtml(project,batches));
}));
app.get('/api/projects/:id/measurements/:measurementId', requireAuth, wrap(async (req,res) => {
 const project=await assertProject(req,res); if(!project) return;
 if(!/^\d+$/.test(req.params.measurementId)) return res.status(400).send('Invalid measurement');
 const batch=await one('SELECT * FROM measurement_batches WHERE id=$1 AND project_id=$2',[req.params.measurementId,project.id]);
 if(!batch) return res.status(404).send('Measurement not found');
 const rows=await measurementRows(pool,project.id,batch.id);
 const checks=await many('SELECT * FROM measurement_checks WHERE measurement_id=$1 ORDER BY prompt_id,engine,run_index',[batch.id]);
 const status=measurementStatus(batch,rows,project.domain);
 if(req.query.format==='json') {
  const attempts=await many('SELECT * FROM provider_attempts WHERE measurement_id=$1 ORDER BY started_at,id',[batch.id]);
  const retrospective=await many('SELECT b.entity_id,b.analysis FROM competitor_baselines b JOIN entities e ON e.id=b.entity_id WHERE e.project_id=$1 AND b.measurement_id=$2',[project.id,batch.id]);
  return res.json({project:{id:project.id,name:project.name,domain:project.domain},measurement:batch,status,checks,rows,attempts,retrospective});
 }
 const {measurementHtml}=await import('./lib/measurement-archive.js');
 res.type('html').send(measurementHtml(project,batch,rows,status,checks));
}));

app.get('/api/projects/:id/measurements/:measurementId/recovery',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 if(!/^\d+$/.test(req.params.measurementId))return res.status(400).json({error:'Invalid measurement'});
 try {res.json(await runCycleForProject(project.id,{recoverFrom:Number(req.params.measurementId),previewRecovery:true}));}
 catch(error){res.status(409).json({error:error.message});}
}));
app.post('/api/projects/:id/measurements/:measurementId/recovery',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 if(!/^\d+$/.test(req.params.measurementId))return res.status(400).json({error:'Invalid measurement'});
 if(['starting','asking','thinking'].includes(cycles.get(project.id)?.phase))return res.status(409).json({error:'A measurement is already running.'});
 const sourceId=Number(req.params.measurementId);
 let preview;
 try {preview=await runCycleForProject(project.id,{recoverFrom:sourceId,previewRecovery:true});}
 catch(error){return res.status(409).json({error:error.message});}
 if(preview.alreadyRecovered)return res.json(preview);
 if(preview.blocked)return res.status(409).json({error:preview.reason});
 if(Number(req.body?.confirmedRetry)!==preview.retry)return res.status(409).json({error:'Review the recovery count again before starting.'});
 if(['starting','asking','thinking'].includes(cycles.get(project.id)?.phase))return res.status(409).json({error:'A measurement is already running.'});
 cycles.set(project.id,{phase:'starting',total:preview.retry,done:0,startedAt:Date.now()});
 res.json({started:true,...preview});
 runCycleForProject(project.id,{recoverFrom:sourceId,onProgress:p=>cycles.set(project.id,{...cycles.get(project.id),...p})})
  .then(summary=>cycles.set(project.id,{phase:summary.blocked?'failed':summary.partial?'partial':'done',error:summary.reason,summary}))
  .catch(error=>{console.error('Recovery failed:',error);cycles.set(project.id,{phase:'failed',error:error.message});});
}));

app.post('/api/projects/:id/measurements/:measurementId/reanalyse',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const batch=await one('SELECT * FROM measurement_batches WHERE id=$1 AND project_id=$2',[Number(req.params.measurementId),project.id]);
 if(!batch?.settings?.entities?.length)return res.status(409).json({error:'This measurement has no recorded entity set.'});
 const rows=(await measurementRows(pool,project.id,batch.id)).filter(r=>r.ok&&r.response_text?.trim());
 if(rows.length>5000)return res.status(409).json({error:'This measurement needs an offline full-evidence reanalysis.'});
 const {retrospective}=await import('./lib/competitor-review.js');
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  const updated=[];
  for(const original of batch.settings.entities) {
   const entity=(await client.query('SELECT * FROM entities WHERE id=$1 AND project_id=$2 FOR UPDATE',[original.id,project.id])).rows[0];
   if(!entity)throw new Error('An original entity was deleted. Review the report scope first.');
   const reviewed=reviewedEntityNames(entity);
   const analysis=await retrospective(rows,reviewed);analysis.revisedAliases=true;analysis.originalMeasurement=Number(batch.id);
   await client.query('UPDATE entities SET aliases=$2 WHERE id=$1',[entity.id,reviewed.aliases]);
   await client.query(`INSERT INTO competitor_baselines(entity_id,measurement_id,analysis) VALUES($1,$2,$3::jsonb)
    ON CONFLICT(entity_id) DO UPDATE SET measurement_id=EXCLUDED.measurement_id,analysis=EXCLUDED.analysis`,[entity.id,batch.id,JSON.stringify(analysis)]);
   updated.push({name:reviewed.name,aliases:reviewed.aliases,measured:analysis.measured,named:analysis.named});
  }
  await client.query('INSERT INTO method_notes(project_id,note,detail) VALUES($1,$2,$3)',[project.id,`Bilingual reanalysis of measurement ${batch.id}`,`Scoring visible-text-v3-ar applied to ${rows.length} retained answers. Original raw answers, scoring rows and settings preserved. New results are labelled retrospective analysis.`]);
  await client.query('COMMIT');res.json({measurementId:batch.id,scoringPolicy:'visible-text-v3-ar',entities:updated,providerCalls:0});
 } catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}));

app.get('/api/projects/:id/report/prepare', requireAuth, wrap(async (req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const rows=await many(`SELECT r.id,r.project_id,r.title,r.notes,r.review_decision,r.assignee,r.status,
 n.title AS saved_title,n.notes AS saved_notes,n.selected_at,n.decision_snapshot FROM recommendations r
 LEFT JOIN report_review_notes n ON n.recommendation_id=r.id AND n.project_id=r.project_id
 WHERE r.project_id=$1 AND (n.recommendation_id IS NOT NULL OR r.review_decision->>'stage' IN ('ready','investigate','no_change'))
 ORDER BY (n.recommendation_id IS NOT NULL) DESC,r.updated_at DESC,r.id`,[project.id]);
 const {reportPreparationHtml}=await import('./lib/report-preparation.js');
 const {aiTraffic}=await import('./lib/report.js');
 const traffic=await aiTraffic(project.id,90,{window:'saved'}).catch(()=>({state:'error',why:'Analytics coverage could not be checked. Try refreshing this page.'}));
 const search=await many("SELECT origin_details FROM prompts WHERE project_id=$1 AND active AND source LIKE 'gsc%'",[project.id])
  .then(questions=>({connected:gscAuth(project).connected,siteUrl:project.gsc_site_url,questions})).catch(()=>null);
 res.type('html').send(reportPreparationHtml(project,rows,traffic,search,req.query));
}));

// Saved report copies remain private to users with access to this project.
app.get('/api/projects/:id/report/snapshots',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 res.set('Cache-Control','no-store');
 const {listReportSnapshots}=await import('./lib/report-snapshots.js');
 res.json({snapshots:await listReportSnapshots(project.id)});
}));
app.post('/api/projects/:id/report/snapshots',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 if(!req.is('application/json'))return res.status(400).json({error:'Use the report preparation save control.'});
 const {reportRange}=await import('./lib/report-loading.js');
 const range=reportRange(req.body||{});
 for(const key of ['from','to'])if(req.body?.[key]&&range.get(key)!==req.body[key])return res.status(400).json({error:'Choose valid report dates.'});
 if(range.get('from')&&range.get('to')&&range.get('from')>range.get('to'))return res.status(400).json({error:'Choose a valid report period.'});
 try{
  const {saveReportSnapshot}=await import('./lib/report-snapshots.js');
  const saved=await saveReportSnapshot(project,req.body?.requestId,req.session.userId,Object.fromEntries(range));
  res.json({id:saved.id});
 }catch(error){console.error('Report snapshot save failed:',error.message);res.status(400).json({error:error.code==='42P01'?'Apply the database migration before saving report versions.':'The report version could not be saved. Check saved versions before retrying. No AI request was made.'});}
}));
app.get('/api/projects/:id/report/snapshots/:snapshotId',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const {snapshotIdValid}=await import('./lib/report-snapshots.js');
 if(!snapshotIdValid(req.params.snapshotId))return res.status(404).send('Saved report not found.');
 const row=await one('SELECT full_html,ceo_html FROM report_snapshots WHERE id=$1 AND project_id=$2',[req.params.snapshotId,project.id]);
 if(!row)return res.status(404).send('Saved report not found.');
 res.set('Cache-Control','private, no-store');
 res.type('html').send(req.query.view==='ceo'?row.ceo_html:row.full_html);
}));

// Read-only preparation check. No paid generation and no approval changes.
app.get('/api/projects/:id/report/analysis-status',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 res.set('Cache-Control','no-store');
 const {reportRange}=await import('./lib/report-loading.js');
 const range=reportRange(req.query);
 if(range.get('from')&&range.get('to')&&range.get('from')>range.get('to'))return res.status(400).json({error:'Choose a valid report period.'});
 try{
  const {buildReport}=await import('./lib/report.js');
  const {analysisInclusionStatus}=await import('./lib/report-analyst-store.js');
  const report=await buildReport(project.id,Object.fromEntries(range),{presentationOnly:true});
  res.json(await analysisInclusionStatus(report));
 }catch(error){
  console.error('Report analysis status check failed:',error.message);
  res.status(503).json({error:'Analysis inclusion could not be verified. Open AI report analysis to review it before sharing.'});
 }
}));

// Analyst generation is explicit. Report reads never call a model.
app.get('/api/projects/:id/report/analyst',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const {buildReport}=await import('./lib/report.js');
 const {reportRange}=await import('./lib/report-loading.js');
 const {reportPacket}=await import('./lib/report-analyst-store.js');
 const {packetHash,analystModel}=await import('./lib/report-analyst.js');
 const {analystPageHtml}=await import('./lib/report-analyst-html.js');
 const range=reportRange(req.query);
 if(range.get('from')&&range.get('to')&&range.get('from')>range.get('to'))return res.status(400).send('Choose a valid report period.');
 const report=await buildReport(project.id,Object.fromEntries(range),{presentationOnly:true});
 const packet=await reportPacket(report);packet.hash=packetHash(packet);
 const rows=await many('SELECT * FROM report_analyst_drafts WHERE project_id=$1 ORDER BY id DESC LIMIT 10',[project.id]);
 const currentDraft=rows.find(r=>r.status==='draft'&&r.evidence_hash===packet.hash)||await one("SELECT * FROM report_analyst_drafts WHERE project_id=$1 AND evidence_hash=$2 AND status='draft' ORDER BY id DESC LIMIT 1",[project.id,packet.hash]);
 res.type('html').send(analystPageHtml(project,range,packet,rows,analystModel(),currentDraft));
}));
app.post('/api/projects/:id/report/analyst',requireAuth,wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 // JSON requests and same-site session cookies prevent cross-site form submissions.
 if(!req.is('application/json'))return res.status(415).json({error:'Send a JSON request.'});
 const op=req.body?.operation;
 if(!['generate','regenerate','approve','remove','recover','edit'].includes(op))return res.status(400).json({error:'Unknown analysis operation.'});
 if(op==='remove'){
  await query('UPDATE report_analyst_drafts SET approved_at=NULL,approved_by=NULL WHERE project_id=$1',[project.id]);
  return res.json({ok:true});
 }
 const {buildReport}=await import('./lib/report.js');
 const {reportRange}=await import('./lib/report-loading.js');
 const range=reportRange(req.query);
 if(range.get('from')&&range.get('to')&&range.get('from')>range.get('to'))return res.status(400).json({error:'Choose a valid report period.'});
 const report=await buildReport(project.id,Object.fromEntries(range),{presentationOnly:true});
 const {generateAnalysis,approveAnalysis,recoverAnalysis,editAnalysis}=await import('./lib/report-analyst-store.js');
 try{
  if(op==='generate'||op==='regenerate'){const draft=await generateAnalysis(report,req.session.userId,{regenerate:op==='regenerate'});return res.json({ok:true,id:draft.id});}
  if(!/^\d+$/.test(String(req.body.id||'')))return res.status(400).json({error:'Choose a saved draft.'});
  if(op==='recover'){await recoverAnalysis(report,req.body.id);return res.json({ok:true});}
  if(op==='edit'){await editAnalysis(report,req.body.id,req.session.userId,req.body.revision,req.body.changes);return res.json({ok:true});}
  await approveAnalysis(report,req.body.id,req.session.userId,req.body.revision);res.json({ok:true});
 }catch(error){res.status(400).json({error:error.message});}
}));

// Respond immediately with an honest waiting screen, before building the report.
app.get('/api/projects/:id/report/open', requireAuth, wrap(async(req,res)=>{
 const project=await assertProject(req,res);if(!project)return;
 const {reportLoadingHtml}=await import('./lib/report-loading.js');
 res.type('html').send(reportLoadingHtml(project,req.query));
}));

app.get('/api/projects/:id/report', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const { buildReport } = await import('./lib/report.js');
  // A period makes the document about a window rather than about everything,
  // which is what lets two reports be compared.
  const format = String(req.query.format || 'html');
  const started = performance.now();
  const report = await buildReport(project.id, { from: req.query.from, to: req.query.to }, {presentationOnly:format==='html' && req.query.detail!=='1'});
  if(format==='html' && req.query.detail!=='1'){
    const {currentAnalysis}=await import('./lib/report-analyst-store.js');
    try{const analysis=await currentAnalysis(report);if(analysis?.stale)report.analystNotice='AI analysis is withheld because its evidence has changed. Review a fresh draft in report preparation.';else report.analyst=analysis;}
    catch(error){console.error('Report analyst verification failed:',error.message);report.analystNotice=error.code==='42P01'?'AI analysis is unavailable until the database update is applied.':'AI analysis could not be verified and has been left out. Review it in report preparation before sharing.';}
  }
  res.setHeader('Server-Timing', `report;dur=${(performance.now()-started).toFixed(1)}`);

  const stamp = new Date().toISOString().slice(0, 10);
  const slug = String(project.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  if (format === 'json') return res.json(report);

  if (format === 'csv') {
    const { reportCsv } = await import('./lib/report-html.js');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    // Named for what it holds now that it is everything, not just actions.
    res.setHeader('Content-Disposition', `attachment; filename="${slug}-details-${stamp}.csv"`);
    return res.send(reportCsv(report));
  }

  const { reportHtml } = await import('./lib/report-html.js');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Opened in a tab so it can be read and printed to PDF, rather than
  // downloaded as a file nobody looks at.
  /**
   * Saving the HTML gave someone a file they then had to open and print, so
   * the download button produced the wrong artefact. This opens the report
   * with the save dialog already up, which is one action to a PDF.
   */
  res.send(reportHtml(report, { print: req.query.print === '1', detailed: req.query.detail === '1', ceo: req.query.view === 'ceo' }));
}));

/**
 * Questions from a topic. Returned for approval rather than saved: a generated
 * question is a suggestion until someone who knows the business agrees.
 */
app.post('/api/projects/:id/prompts/from-topic', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const topic = String(req.body?.topic || '').trim();
  if (topic.length < 3) return res.status(400).json({ error: 'Give it a topic to work from.' });

  const { questionsForTopic } = await import('./lib/prompts.js');
  const existing = new Set(
    (await many('SELECT lower(text) AS t FROM prompts WHERE project_id = $1', [project.id])).map((r) => r.t)
  );

  let questions = [];
  try {
    questions = await questionsForTopic({
      topic,
      brand: project.brand_name,
      domain: project.domain,
      category: project.category,
      market: project.market,
      qualifier: project.qualifier
    });
  } catch (err) {
    return res.status(502).json({ error: `Could not generate questions: ${err.message}` });
  }

  if (!questions.length) {
    return res.status(502).json({ error: 'Nothing usable came back. Try a more specific topic, or write the question yourself.' });
  }

  res.json({
    topic,
    questions: questions.map((q) => ({ text: q, duplicate: existing.has(q.toLowerCase()) }))
  });
}));

/* ---------------- buyer personas ---------------- */

app.get('/api/projects/:id/personas', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const { listPersonas } = await import('./lib/personas.js');
  const personas = await listPersonas(project.id);

  /**
   * The questions each buyer type is actually asking.
   *
   * Without these the card looks identical whether it has no questions or
   * twenty, so "Add their questions" reads the same either way and the only
   * feedback is being told it is already done.
   */
  const rows = await many(
    `SELECT pr.persona_id, pr.id, pr.text, pr.active, pe.descriptor
     FROM prompts pr JOIN personas pe ON pe.id = pr.persona_id
     WHERE pr.project_id = $1 ORDER BY pr.id`,
    [project.id]
  );

  const byPersona = new Map();
  for (const r of rows) {
    if (!byPersona.has(r.persona_id)) byPersona.set(r.persona_id, []);
    // Stored with the descriptor prefixed, which is unreadable in a list.
    const prefix = String(r.descriptor || '').replace(/[.]+$/, '');
    byPersona.get(r.persona_id).push({
      id: r.id,
      text: r.text.startsWith(prefix) ? r.text.slice(prefix.length + 2) : r.text,
      active: r.active
    });
  }

  res.json({
    personas: personas.map((p) => ({ ...p, questions: byPersona.get(p.id) || [] }))
  });
}));

/** Remove one question from a buyer type without removing the buyer type. */
app.delete('/api/personas/:personaId/questions/:promptId', requireAuth, wrap(async (req, res) => {
  const row = await one(
    `DELETE FROM prompts pr USING personas pe, projects p
     WHERE pr.id = $1 AND pr.persona_id = $2 AND pe.id = pr.persona_id
       AND p.id = pr.project_id AND p.org_id = $3
     RETURNING pr.id`,
    [Number(req.params.promptId), Number(req.params.personaId), req.session.orgId]
  );
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

/**
 * Suggest personas from whatever evidence exists. Search Console first,
 * because those are questions real people typed on their way here.
 */
app.post('/api/projects/:id/personas/suggest', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const { suggestPersonas } = await import('./lib/personas.js');

  let gscQueries = [];
  try {
    if (project.gsc_site_url && gscAuth(project).connected) {
      const { fetchQueries } = await import('./lib/gsc.js');
      gscQueries = await fetchQueries(project, { days: 90, limit: 200 });
    }
  } catch {
    // Personas are still worth suggesting without it; they are just weaker.
  }

  let pageText = '';
  try {
    const { fetchPage } = await import('./lib/discover.js');
    const page = await fetchPage(`https://${project.domain}`);
    pageText = page?.text || '';
  } catch {
    /* the site may be unreachable */
  }

  const personas = await suggestPersonas(project, { gscQueries, pageText });
  res.json({
    personas,
    evidence: {
      searchConsole: gscQueries.length,
      site: Boolean(pageText),
      // Said plainly, because a persona from a category name is a guess and
      // the customer should know which of these they are looking at.
      note: gscQueries.length
        ? `Derived from ${gscQueries.length} real search queries.`
        : pageText
          ? 'Derived from your site, since Search Console is not connected. Connecting it makes these considerably better.'
          : 'Derived from your category alone. These are guesses until Search Console is connected.'
    }
  });
}));

app.post('/api/projects/:id/personas', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const { savePersona } = await import('./lib/personas.js');

  const chosen = Array.isArray(req.body?.personas) ? req.body.personas : [];
  if (!chosen.length) return res.status(400).json({ error: 'Nothing to save' });

  const { personaOverlap } = await import('./lib/personas.js');
  const existing = await many('SELECT name, descriptor FROM personas WHERE project_id = $1', [project.id]);

  const saved = [];
  const overlapping = [];

  for (const p of chosen.slice(0, 6)) {
    if (!p?.name || !p?.descriptor) continue;

    // Two personas that ask the same questions cost twice and measure once.
    // Saved anyway, because the customer may know something we do not, but
    // said out loud rather than discovered later in the question list.
    const near = [...existing, ...saved].find((e) => personaOverlap(e, p) >= 0.4);
    if (near) overlapping.push({ name: p.name, like: near.name });

    saved.push(await savePersona(project.id, p));
  }

  res.json({
    saved: saved.length,
    personas: saved,
    overlapping,
    note: overlapping.length
      ? `${overlapping.map((o) => `"${o.name}" overlaps heavily with "${o.like}"`).join('; ')}. They will ask similar questions and are likely to get the same answers, at twice the cost. Worth keeping only one unless you know they buy differently.`
      : null
  });
}));

app.patch('/api/personas/:personaId', requireAuth, wrap(async (req, res) => {
  const row = await one(
    `UPDATE personas pe SET
       active = COALESCE($3, pe.active),
       descriptor = COALESCE(NULLIF($4,''), pe.descriptor)
     FROM projects p
     WHERE pe.id = $1 AND p.id = pe.project_id AND p.org_id = $2
     RETURNING pe.*`,
    [Number(req.params.personaId), req.session.orgId, req.body?.active ?? null, req.body?.descriptor ?? '']
  );
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
}));

app.delete('/api/personas/:personaId', requireAuth, wrap(async (req, res) => {
  const row = await one(
    `DELETE FROM personas pe USING projects p
     WHERE pe.id = $1 AND p.id = pe.project_id AND p.org_id = $2 RETURNING pe.id`,
    [Number(req.params.personaId), req.session.orgId]
  );
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

/**
 * Add a persona's version of the questions already being tracked.
 *
 * Explicit rather than automatic: each one multiplies the question count and
 * therefore the bill, so the customer chooses and sees the cost first.
 */
/**
 * Show what would be added before adding it.
 *
 * Adding questions someone has not read, to something they are billed for,
 * is not a reasonable thing to ask of a single click. The Search Console
 * import already previews; this should have too.
 */
app.get('/api/personas/:personaId/preview', requireAuth, wrap(async (req, res) => {
  const persona = await one(
    `SELECT pe.*, p.id AS project_id FROM personas pe JOIN projects p ON p.id = pe.project_id
     WHERE pe.id = $1 AND p.org_id = $2`,
    [Number(req.params.personaId), req.session.orgId]
  );
  if (!persona) return res.status(404).json({ error: 'Not found' });

  const { asPersona } = await import('./lib/personas.js');
  const base = await many(
    `SELECT id, text, cluster, intent, ai_search_volume FROM prompts
     WHERE project_id = $1 AND persona_id IS NULL AND active
     ORDER BY id NULLS LAST LIMIT 20`,
    [persona.project_id]
  );

  // Anything already added should be shown as such rather than offered twice.
  const existing = new Set(
    (await many('SELECT text FROM prompts WHERE project_id = $1 AND persona_id = $2', [persona.project_id, persona.id]))
      .map((r) => r.text)
  );

  res.json({
    persona: { id: persona.id, name: persona.name, descriptor: persona.descriptor },
    questions: base.map((q) => ({
      baseId: q.id,
      original: q.text,
      text: asPersona(q.text, persona),
      cluster: q.cluster,
      volume: q.ai_search_volume,
      alreadyAdded: existing.has(asPersona(q.text, persona))
    }))
  });
}));

app.post('/api/personas/:personaId/apply', requireAuth, wrap(async (req, res) => {
  const persona = await one(
    `SELECT pe.*, p.id AS project_id FROM personas pe JOIN projects p ON p.id = pe.project_id
     WHERE pe.id = $1 AND p.org_id = $2`,
    [Number(req.params.personaId), req.session.orgId]
  );
  if (!persona) return res.status(404).json({ error: 'Not found' });

  const { asPersona } = await import('./lib/personas.js');

  // Explicit ids where the customer has chosen; the old top-N behaviour only
  // as a fallback.
  const chosen = Array.isArray(req.body?.baseIds) ? req.body.baseIds.map(Number).filter(Boolean) : null;
  const base = chosen?.length
    ? await many(
        `SELECT id, text, cluster, intent, ai_search_volume, source, origin_details FROM prompts
         WHERE project_id = $1 AND persona_id IS NULL AND id = ANY($2::int[])`,
        [persona.project_id, chosen]
      )
    : await many(
        `SELECT id, text, cluster, intent, ai_search_volume, source, origin_details FROM prompts
         WHERE project_id = $1 AND persona_id IS NULL AND active
         ORDER BY id NULLS LAST LIMIT $2`,
        [persona.project_id, Math.min(Number(req.body?.limit) || 5, 15)]
      );

  let added = 0;
  for (const q of base) {
    const r = await query(
      `INSERT INTO prompts (project_id, text, cluster, intent, ai_search_volume, source, persona_id, active, origin_details)
       VALUES ($1,$2,$3,$4,$5,'persona',$6,true,$7::jsonb)
       ON CONFLICT (project_id, text) DO NOTHING`,
      [persona.project_id, asPersona(q.text, persona), q.cluster, q.intent, null, persona.id, JSON.stringify({...q.origin_details, baseQuestionId: q.id, baseSource: q.source})]
    );
    added += r.rowCount;
  }

  res.json({ added, persona: persona.name });
}));

/** Did the last assignment email actually send? */
app.get('/api/notifications/last-assignment', requireAuth, wrap(async (req, res) => {
  const row = await one(
    `SELECT emailed, email_error, title, created_at FROM notifications
     WHERE kind = 'assignment' ORDER BY created_at DESC LIMIT 1`
  );
  res.json(row || {});
}));

/** Whether each persona is actually changing the answer. */
app.get('/api/projects/:id/personas/lift', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const { personaLift } = await import('./lib/personas.js');
  const cycle = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]))?.d;
  if (!cycle) return res.json({ lift: [], note: 'Nothing measured yet.' });
  res.json({ lift: await personaLift(project.id, cycle), cycle });
}));

/* ---------------- cross-account protection ---------------- */

/**
 * Google posts here when one of our users' Google accounts is compromised,
 * disabled, or has its grants revoked.
 *
 * Deliberately unauthenticated: the signature on the token is the
 * authentication, and anything that does not verify is recorded and
 * discarded. Always answers 202, because arguing with Google's delivery
 * retries helps nobody.
 */
app.post('/api/security/risc', express.text({ type: '*/*', limit: '256kb' }), wrap(async (req, res) => {
  const { verifyToken, applyEvent, logEvent } = await import('./lib/risc.js');
  const raw = typeof req.body === 'string' ? req.body : String(req.body || '');

  let claims = null;
  try {
    claims = await verifyToken(raw.trim(), { audience: process.env.GOOGLE_CLIENT_ID });
  } catch (err) {
    await logEvent({ verified: false, claims: null, actions: [], error: String(err.message), raw });
    // 202 even on rejection: a public endpoint should not tell a prober
    // whether its forgery was close.
    return res.status(202).end();
  }

  try {
    const actions = await applyEvent(claims);
    await logEvent({ verified: true, claims, actions, raw });

    // A dropped connection is something the customer will notice, so we
    // should know before they ask.
    const dropped = actions.filter((a) => /disconnected [1-9]/.test(a.action));
    if (dropped.length) {
      const { notify } = await import('./lib/notify.js');
      notify({
        kind: 'problem',
        title: 'Google security event: connections dropped',
        subject: 'Cited: a Google account event disconnected a customer',
        lead: 'Google reported a problem with a connected account, so we removed the stored credential. The customer will need to reconnect.',
        rows: dropped.map((d) => [d.email || 'unknown', d.action])
      });
    }
  } catch (err) {
    // A duplicate jti means we have already acted on this token.
    await logEvent({ verified: true, claims, actions: [], error: String(err.message), raw }).catch(() => {});
  }

  res.status(202).end();
}));

/**
 * A GET here is a person checking the endpoint exists, not Google. Answering
 * with an Express 404 page looks like the receiver is missing when it is not,
 * so say plainly what this is.
 */
app.get('/api/security/risc', (_req, res) => {
  res.json({
    endpoint: 'Cross-Account Protection receiver',
    accepts: 'POST application/secevent+jwt',
    status: 'ready',
    note: 'Security Event Tokens are verified against Google\'s published keys. Anything unsigned is recorded and discarded.'
  });
});

/** Proof the endpoint is live and what it has seen. */
app.get('/api/security/risc/status', requireAuth, wrap(async (_req, res) => {
  const { recentEvents, eventCounts } = await import('./lib/risc.js');
  res.json({ counts: await eventCounts(), recent: await recentEvents(20) });
}));

/* ---------------- assigned tasks ---------------- */

/**
 * A signed link to everything assigned to one address.
 *
 * The person given the work is often outside the account: a contractor, a
 * client's marketing lead. Sending them to a dashboard they cannot open is
 * the same as sending them nothing, so the token is the authorisation and it
 * is scoped to that address alone.
 */
function tasksLinkFor(email, orgId, req) {
  const token = signState({ a: String(email).toLowerCase(), o: orgId });
  return `${req.protocol}://${req.get('host')}/tasks?t=${encodeURIComponent(token)}`;
}

app.get('/tasks', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'tasks.html'));
});

app.get('/api/tasks', wrap(async (req, res) => {
  // Thirty days, because a task list is not a session and a link in an email
  // gets opened days later.
  const state = readState(req.query.t, 30 * 24 * 60 * 60 * 1000);
  if (!state?.a) return res.status(401).json({ error: 'That link has expired. Ask for a new one.' });

  const rows = await many(
    `SELECT r.id, r.title, r.action, r.status, r.due_date, r.notes, r.type, r.priority,
            r.target_url, r.evidence, p.name AS site, p.domain
     FROM recommendations r
     JOIN projects p ON p.id = r.project_id
     WHERE p.org_id = $1 AND lower(r.assignee) = $2
     ORDER BY
       CASE WHEN r.due_date IS NOT NULL AND r.due_date < CURRENT_DATE AND r.status IN ('open','doing') THEN 0 ELSE 1 END,
       r.due_date NULLS LAST, r.priority DESC`,
    [state.o, state.a]
  );

  res.json({ assignee: state.a, tasks: rows });
}));

/** The assignee can move their own tasks along, which is the point of sending it. */
app.patch('/api/tasks/:id', wrap(async (req, res) => {
  const state = readState(req.query.t, 30 * 24 * 60 * 60 * 1000);
  if (!state?.a) return res.status(401).json({ error: 'That link has expired.' });

  const status = String(req.body?.status || '');
  if (!['open', 'doing', 'done'].includes(status)) return res.status(400).json({ error: 'Unknown status' });

  const row = await one(
    `UPDATE recommendations r SET
       status = $3,
       started_at = CASE WHEN $3 = 'doing' AND r.started_at IS NULL THEN now() ELSE r.started_at END,
       completed_at = CASE WHEN $3 = 'done' THEN now() ELSE NULL END,
       overdue_notified_at = CASE WHEN $3 = 'done' THEN r.overdue_notified_at ELSE NULL END,
       updated_at = now()
     FROM projects p
     WHERE r.id = $1 AND p.id = r.project_id AND p.org_id = $2 AND lower(r.assignee) = $4
     RETURNING r.id, r.status`,
    [Number(req.params.id), state.o, status, state.a]
  );
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
}));

/** Everyone with work, across every site on the account. */
app.get('/api/assigned', requireAuth, wrap(async (req, res) => {
  const rows = await many(
    `SELECT r.id, r.title, r.status, r.due_date, r.assignee, r.priority, r.type,
            p.id AS project_id, p.name AS site,
            (r.due_date IS NOT NULL AND r.due_date < CURRENT_DATE AND r.status IN ('open','doing')) AS overdue
     FROM recommendations r
     JOIN projects p ON p.id = r.project_id
     WHERE p.org_id = $1 AND r.assignee IS NOT NULL AND r.assignee <> ''
     ORDER BY lower(r.assignee), r.due_date NULLS LAST, r.priority DESC`,
    [req.session.orgId]
  );

  const people = new Map();
  for (const r of rows) {
    const key = r.assignee.toLowerCase();
    if (!people.has(key)) {
      people.set(key, { assignee: r.assignee, open: 0, doing: 0, done: 0, overdue: 0, tasks: [] });
    }
    const p = people.get(key);
    if (p[r.status] !== undefined) p[r.status] += 1;
    if (r.overdue) p.overdue += 1;
    p.tasks.push(r);
  }

  res.json({
    people: [...people.values()].sort((a, b) => b.overdue - a.overdue || b.open + b.doing - (a.open + a.doing)),
    unassigned: (await one(
      `SELECT COUNT(*)::int AS n FROM recommendations r JOIN projects p ON p.id = r.project_id
       WHERE p.org_id = $1 AND (r.assignee IS NULL OR r.assignee = '') AND r.status IN ('open','doing')`,
      [req.session.orgId]
    )).n
  });
}));

/** A fresh link for an assignee, to paste or resend. */
app.get('/api/assigned/:email/link', requireAuth, wrap(async (req, res) => {
  res.json({ url: tasksLinkFor(req.params.email, req.session.orgId, req) });
}));

/* ---------------- admin ---------------- */

mountResearch(app,{many,one,requireAdmin,wrap});

app.get('/admin', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'admin.html'));
});

/** Everyone who has signed up, with what they have done since. */
app.get('/api/admin/accounts', requireAdmin, wrap(async (_req, res) => {
  const month = new Date().toISOString().slice(0, 7) + '-01';

  /**
   * One row per account, not per person.
   *
   * Joining users to orgs multiplied every org-level figure by the number of
   * people on it, so a two-person account showed its sites, runs and spend
   * twice and the total was double the real one. Sites, runs and money belong
   * to the org; only the people are per user.
   */
  const rows = await many(
    `SELECT o.id AS org_id, o.name AS org, o.internal,
            s.plan, s.status AS sub_status,
            (SELECT COUNT(*)::int FROM projects p WHERE p.org_id = o.id) AS sites,
            (SELECT COUNT(*)::int FROM prompts pr JOIN projects p ON p.id = pr.project_id WHERE p.org_id = o.id) AS questions,
            (SELECT COUNT(*)::int FROM runs r JOIN projects p ON p.id = r.project_id WHERE p.org_id = o.id) AS runs,
            (SELECT MAX(r.created_at) FROM runs r JOIN projects p ON p.id = r.project_id WHERE p.org_id = o.id) AS last_run,
            COALESCE(um.calls, 0) AS calls_this_month,
            COALESCE(um.spend_usd, 0) AS spend_this_month,
            (SELECT MIN(u.created_at) FROM users u WHERE u.org_id = o.id) AS joined,
            (SELECT json_agg(json_build_object(
                'email', u.email,
                'verified', u.email_verified_at IS NOT NULL,
                'joined', u.created_at
              ) ORDER BY u.created_at)
             FROM users u WHERE u.org_id = o.id) AS people
     FROM orgs o
     LEFT JOIN subscriptions s ON s.org_id = o.id
     LEFT JOIN usage_monthly um ON um.org_id = o.id AND um.month = $1
     ORDER BY (SELECT MIN(u.created_at) FROM users u WHERE u.org_id = o.id) DESC NULLS LAST`,
    [month]
  );

  const accounts = rows.map((r) => ({ ...r, people: r.people || [] }));

  res.json({
    accounts,
    summary: {
      total: accounts.length,
      people: accounts.reduce((n, a) => n + a.people.length, 0),
      verified: accounts.filter((a) => a.people.some((p) => p.verified)).length,
      paying: accounts.filter((a) => a.plan && a.plan !== 'free' && a.sub_status === 'active').length,
      active: accounts.filter((a) => a.runs > 0).length,
      // Summed once per account, which is where the double came from.
      spend: Math.round(accounts.reduce((n, a) => n + Number(a.spend_this_month || 0), 0) * 100) / 100
    }
  });
}));

/**
 * Remove an account and everything under it.
 *
 * Irreversible and cascading, so it names what will go and refuses the two
 * cases that are almost always a mistake: your own account, and a paying one.
 */
app.delete('/api/admin/accounts/:orgId', requireAdmin, wrap(async (req, res) => {
  const orgId = Number(req.params.orgId);
  if (orgId === req.session.orgId) {
    return res.status(400).json({ error: 'That is the account you are signed in with.' });
  }

  const sub = await one("SELECT plan, status FROM subscriptions WHERE org_id = $1", [orgId]);
  if (sub && sub.plan !== 'free' && sub.status === 'active' && req.query.force !== '1') {
    return res.status(409).json({
      error: `That account is on the ${sub.plan} plan and still active. Cancel the subscription in Stripe first, or repeat with force if you are certain.`,
      needsForce: true
    });
  }

  const counts = await one(
    `SELECT (SELECT COUNT(*)::int FROM projects WHERE org_id = $1) AS sites,
            (SELECT COUNT(*)::int FROM runs r JOIN projects p ON p.id = r.project_id WHERE p.org_id = $1) AS runs`,
    [orgId]
  );

  // Projects cascade to prompts, runs, mentions and citations by foreign key.
  await query('DELETE FROM orgs WHERE id = $1', [orgId]);
  res.json({ ok: true, removed: counts });
}));

/* ---------------- feedback ---------------- */

const FEEDBACK_KINDS = ['bug', 'idea', 'confusing', 'praise', 'other'];

/**
 * Open to signed-out visitors as well, because the public demo is where the
 * first impression forms and that is exactly the feedback worth having.
 */
app.post('/api/feedback', wrap(async (req, res) => {
  const message = String(req.body?.message || '').trim();
  if (message.length < 4) return res.status(400).json({ error: 'Tell us a little more than that' });
  if (message.length > 4000) return res.status(400).json({ error: 'That is longer than we can store. Trim it a little.' });

  const kind = FEEDBACK_KINDS.includes(req.body?.kind) ? req.body.kind : 'other';
  const email =
    String(req.body?.email || '').trim().toLowerCase() ||
    (req.session?.userId ? (await one('SELECT email FROM users WHERE id = $1', [req.session.userId]))?.email : null);

  // Whatever the browser can tell us, so a report is actionable without a
  // follow-up conversation.
  const context = {
    view: String(req.body?.view || '').slice(0, 40),
    projectId: Number(req.body?.projectId) || null,
    path: String(req.body?.path || '').slice(0, 200),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    viewport: String(req.body?.viewport || '').slice(0, 20),
    startedAt: STARTED_AT
  };

  const row = await one(
    'INSERT INTO feedback (org_id, user_email, kind, message, context) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [req.session?.orgId || null, email, kind, message, JSON.stringify(context)]
  );

  console.log(`Feedback #${row.id} [${kind}] from ${email || 'anonymous'}: ${message.slice(0, 120)}`);
  notifyFeedback({ kind, message, email, view: context.view });
  res.json({ ok: true, id: row.id });
}));

/** Read the queue from the shell: npm run feedback */
app.get('/api/feedback', requireAuth, wrap(async (req, res) => {
  // Only the org that owns the deployment should see everything, so this is
  // scoped to the caller's own organisation.
  const rows = await many(
    `SELECT id, kind, message, user_email, context, status, created_at
     FROM feedback WHERE org_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [req.session.orgId]
  );
  res.json(rows);
}));

/* ---------------- category landscape ---------------- */

/**
 * Reads a pre-built corpus rather than asking questions live, so it costs
 * pennies and does not touch the customer's cycle allowance. Cached briefly
 * because the underlying data moves slowly and clicking about should be free.
 */
const landscapeCache = new Map();

app.get('/api/projects/:id/landscape', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  if (!mentionsConfigured) return res.status(503).json({ error: 'Answer collection is not configured on this deployment' });

  const platform = PLATFORMS[req.query.platform] ? req.query.platform : 'google';
  const key = `${project.id}:${platform}`;
  const hit = landscapeCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return res.json({ ...hit.data, cached: true });

  // The category, not the brand. These fields hold prose written for a person,
  // and a thirty-word description is not a search term, so reduce it first.
  const { toKeyword } = await import('./lib/mentions.js');
  const keywords = [...new Set([
    toKeyword(project.category, { words: 4 }),
    toKeyword(project.category, { words: 2 }),
    toKeyword(`${project.category} ${project.market === 'AE' ? 'uae' : ''}`, { words: 5 })
  ])].filter((k) => k.length > 3).slice(0, 3);

  if (!keywords.length) {
    return res.status(400).json({ error: 'Fill in what the business does on the Setup tab first, in a few plain words.' });
  }

  const rivals = await many(
    "SELECT name, domain FROM entities WHERE project_id = $1 ORDER BY kind DESC, name",
    [project.id]
  );

  try {
    const data = await landscape({
      keywords,
      // Domains are more reliable targets than brand names, which collide.
      targets: [project.domain, ...rivals.map((r) => r.domain).filter(Boolean)].slice(0, 10),
      market: project.market,
      platform
    });
    const payload = { ...data, keywords, brand: project.brand_name, ownDomain: project.domain };
    landscapeCache.set(key, { at: Date.now(), data: payload });
    res.json(payload);
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
}));

app.get('/api/landscape/platforms', (_req, res) => res.json(PLATFORMS));

/* ---------------- Search Console ---------------- */

app.get('/api/projects/:id/gsc', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const auth = gscAuth(project);
  res.json({
    connected: auth.connected,
    ownConnection: auth.own,
    email: auth.email,
    via: auth.via,
    siteUrl: project.gsc_site_url
  });
}));

app.get('/api/projects/:id/gsc/sites', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  // If we know what was granted, say so before spending a round trip.
  //
  // This is now the normal path rather than an edge case: Analytics and
  // Search Console are requested separately, so a fresh connection reaches
  // here too. Telling someone their connection is old would be wrong and
  // would contradict the instruction underneath it.
  const { hasSearchConsoleScope } = await import('./lib/ga4.js');
  if (hasSearchConsoleScope(project) === false) {
    return res.status(400).json({
      error: 'Search Console access has not been granted for this connection yet.',
      fix: 'reconnect'
    });
  }

  try {
    res.json({ sites: await listGscSites(project) });
  } catch (err) {
    res.status(400).json({
      error: String(err.message || err),
      fix: err.fix || null,
      link: err.link || null,
      detail: err.detail || null
    });
  }
}));

app.post('/api/projects/:id/gsc/site', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const url = String(req.body?.siteUrl || '').trim();
  if (!url) return res.status(400).json({ error: 'Choose a property' });
  await query('UPDATE projects SET gsc_site_url = $2 WHERE id = $1', [project.id, url]);
  res.json({ ok: true });
}));

app.get('/api/projects/:id/gsc/candidates', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  /**
   * No Google connection at all is a different situation from a connection
   * missing a scope, and it was falling through to a generic error with no
   * button. The one case where the fix is a single click had no way forward.
   */
  if (!gscAuth(project).connected) {
    return res.status(400).json({
      error: 'Google is not connected for this site yet.',
      fix: 'connect'
    });
  }
  try {
    const { getEntitlements } = await import('./lib/billing.js');
    const e = await getEntitlements(req.session.orgId);
    const active = await one('SELECT COUNT(*)::int AS n FROM prompts WHERE project_id = $1 AND active', [project.id]);

    res.json({
      ...(await gscCandidates(project.id, { days: Math.min(180, Number(req.query.days) || 90) })),
      // Sent with the candidates so the ceiling is stated before anything is
      // chosen, rather than after the work of choosing.
      limit: { questions: e.plan.questions, active: active.n }
    });
  } catch (err) {
    res.status(400).json({ error: String(err.message || err), fix: err.fix || null, link: err.link || null });
  }
}));

app.post('/api/projects/:id/gsc/import', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const chosen = Array.isArray(req.body?.questions) ? req.body.questions : [];
  if (!chosen.length) return res.status(400).json({ error: 'Choose at least one question' });

  const ent = await getEntitlements(req.session.orgId);
  const active = await one('SELECT COUNT(*)::int AS n FROM prompts WHERE project_id = $1 AND active', [project.id]);
  const room = ent.plan.questions - active.n;
  if (room <= 0) {
    return res.status(402).json({
      error: `The ${ent.plan.name} plan allows ${ent.plan.questions} active questions per site. Pause one or upgrade to import more.`,
      upgrade: true
    });
  }

  let added;
  try { added = await importQuestions(project.id, chosen.slice(0, room)); }
  catch (err) { if (err.code === 'GSC_SELECTION_EXPIRED') return res.status(400).json({error:err.message}); throw err; }
  res.json({ ok: true, added, skipped: Math.max(0, chosen.length - room), room });
}));

app.post('/api/projects/:id/gsc/refresh-evidence', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  try { res.json(await refreshSearchEvidence(project)); }
  catch (err) { res.status(400).json({error: err.message}); }
}));

/* ---------------- Google Analytics ---------------- */

const ga4Redirect = (req) => `${req.protocol}://${req.get('host')}/api/ga4/callback`;

app.get('/api/projects/:id/ga4', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  res.json({
    configured: oauthConfigured,
    connected: Boolean(project.ga4_refresh_token) || Boolean(process.env.GOOGLE_REFRESH_TOKEN),
    ownConnection: Boolean(project.ga4_refresh_token),
    email: project.ga4_account_email,
    propertyId: project.ga4_property_id || null,
    propertyName: project.ga4_property_name,
    connectedAt: project.ga4_connected_at,
    syncedAt: project.ga4_sync_info?.propertyId === String(project.ga4_property_id) ? project.ga4_synced_at : null,
    refresh: await ga4Refresh.status(project.id)
  });
}));

app.get('/api/projects/:id/ga4/connect', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  if (!oauthConfigured) return res.status(503).json({ error: 'Google sign-in is not configured on this deployment' });
  // Ask only for what is being connected. "?what=gsc" requests Search
  // Console alone, and Google adds it to any grant already given.
  const what = ['ga4', 'gsc', 'both'].includes(String(req.query.what)) ? String(req.query.what) : 'ga4';
  res.json({
    url: authUrl({
      redirectUri: ga4Redirect(req),
      state: signState({ p: project.id, o: req.session.orgId, w: what }),
      what
    })
  });
}));

// Google sends the visitor back here after the consent screen.
/**
 * Google returns a bare code like "access_denied", which tells the person
 * nothing and tells us less. The most common cause is not the person at all:
 * analytics.readonly and webmasters.readonly are sensitive scopes, so until
 * the app is verified only listed test users can connect.
 */
const OAUTH_ERRORS = {
  access_denied:
    'Google would not allow that connection. Either consent was declined, or this account is not yet permitted to connect. If you did not decline, tell us and we will sort it out, since it is usually something we need to fix rather than you.',
  admin_policy_enforced:
    'Your Google Workspace administrator blocks third-party apps from accessing Analytics and Search Console. They can allow it for this app specifically.',
  disallowed_useragent: 'Google blocks sign-in from inside this browser. Open cited.ae in Chrome or Safari directly and try again.',
  org_internal: 'This Google account belongs to an organisation that only permits internal apps.',
  invalid_client: 'Our Google connection is misconfigured. That is on us, and it is already logged.',
  redirect_uri_mismatch: 'Our Google connection is misconfigured. That is on us, and it is already logged.'
};

app.get('/api/ga4/callback', wrap(async (req, res) => {
  // The project id rides along so the person lands back where they started
  // rather than on whichever site happens to be first.
  const early = readState(req.query.state);
  const site = early?.p ? `&site=${early.p}` : '';
  // Carries what was being connected, so the failure lands where it started.
  const what = early?.w === 'gsc' ? 'gsc' : 'ga4';
  const fail = (msg) => res.redirect(`/app?connected=${what}&error=1&message=${encodeURIComponent(msg)}${site}`);

  if (req.query.error) {
    const code = String(req.query.error);
    // Configuration faults are ours to know about, not the customer's to report.
    if (['invalid_client', 'redirect_uri_mismatch', 'access_denied'].includes(code)) {
      const { notify } = await import('./lib/notify.js');
      notify({
        kind: 'problem',
        title: `Google connection refused: ${code}`,
        subject: `Cited: a Google connection was refused (${code})`,
        lead:
          code === 'access_denied'
            ? 'Usually means the OAuth app is still in Testing, so only listed test users can connect. Check the consent screen publishing status.'
            : 'The OAuth client is misconfigured.',
        rows: [['Error', code], ['Project', String(early?.p || 'unknown')]]
      });
    }
    return fail(OAUTH_ERRORS[code] || `Google refused the connection (${code}).`);
  }
  const state = early;
  if (!state) return res.redirect(`/app?ga4=error&message=${encodeURIComponent('That authorisation link expired. Try connecting again.')}`);
  if (!req.session?.orgId || req.session.orgId !== state.o) return fail('Sign in and try connecting again.');

  const project = await one('SELECT id FROM projects WHERE id = $1 AND org_id = $2', [state.p, state.o]);
  if (!project) return fail('Site not found');

  try {
    const creds = await exchangeCode({ code: String(req.query.code || ''), redirectUri: ga4Redirect(req) });
    // Stored against whichever service was being connected, so the two can
    // be different Google accounts.
    await storeConnection(project.id, creds, state.w === 'gsc' ? 'gsc' : 'ga4');

    /**
     * Return to whichever thing was being connected.
     *
     * The redirect assumed Analytics whatever was asked for, so connecting
     * Search Console from Setup landed on the Traffic tab and then failed
     * listing Analytics properties, which looked like Search Console being
     * broken.
     */
    const what = state.w === 'gsc' ? 'gsc' : 'ga4';
    res.redirect(`/app?connected=${what}&site=${project.id}`);
  } catch (err) {
    fail(err.message);
  }
}));

/**
 * Google accounts already connected elsewhere on this org. An agency running
 * twenty clients off one Google login should not repeat OAuth twenty times.
 */
app.get('/api/ga4/connections', requireAuth, wrap(async (req, res) => {
  const rows = await many(
    `SELECT ga4_account_email AS email,
            COUNT(*)::int AS sites,
            MIN(id)::int AS source_project_id
     FROM projects
     WHERE org_id = $1 AND ga4_refresh_token IS NOT NULL AND ga4_account_email IS NOT NULL
     GROUP BY ga4_account_email
     ORDER BY sites DESC`,
    [req.session.orgId]
  );
  res.json({ connections: rows });
}));

/** Copy an existing authorisation onto another site in the same org. */
app.post('/api/projects/:id/ga4/reuse', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  const source = await one(
    `SELECT ga4_refresh_token, ga4_account_email FROM projects
     WHERE org_id = $1 AND ga4_account_email = $2 AND ga4_refresh_token IS NOT NULL
     LIMIT 1`,
    [req.session.orgId, String(req.body?.email || '')]
  );
  if (!source) return res.status(404).json({ error: 'That Google account is not connected on this account' });

  await query(
    `UPDATE projects SET ga4_refresh_token = $2, ga4_account_email = $3, ga4_connected_at = now(),
                         ga4_property_id = NULL, ga4_property_name = NULL
     WHERE id = $1`,
    [project.id, source.ga4_refresh_token, source.ga4_account_email]
  );
  res.json({ ok: true });
}));

app.get('/api/projects/:id/ga4/properties', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  try {
    res.json({ properties: await listProperties(project) });
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
}));

app.post('/api/projects/:id/ga4/property', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  const id = String(req.body?.propertyId ?? '').trim();
  if (id && !/^\d+$/.test(id)) return res.status(400).json({ error: 'Choose a valid property' });
  await query(`UPDATE projects SET ga4_property_id=$2,ga4_property_name=$3,
    ga4_synced_at=CASE WHEN ga4_property_id::text IS DISTINCT FROM $2::text THEN NULL ELSE ga4_synced_at END,
    ga4_sync_info=CASE WHEN ga4_property_id::text IS DISTINCT FROM $2::text THEN NULL ELSE ga4_sync_info END
    WHERE id=$1`, [project.id,id || null,id ? String(req.body?.propertyName || '').slice(0,200) || null : null]);
  if (id) {
    await ga4Refresh.enqueue(project.id);
    void ga4Refresh.run(project.id).catch(error => console.warn('Analytics import failed:', error.message));
  }
  res.json({ ok:true, importing:Boolean(id) });
}));

app.post('/api/projects/:id/ga4/disconnect', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;

  // "gsc" or "ga4" clears one side; anything else clears the credential and
  // both, which is what someone means by disconnecting Google.
  const what = ['gsc', 'ga4'].includes(req.body?.what) ? req.body.what : 'all';
  await ga4Disconnect(project.id, what);
  res.json({ ok: true, what });
}));

app.post('/api/projects/:id/sync-ga4', requireAuth, wrap(async (req, res) => {
  const project = await assertProject(req, res);
  if (!project) return;
  try {
    res.json(await ga4Refresh.run(project.id));
  } catch (err) {
    res.status(400).json({ error: String(err.message || err) });
  }
}));

app.get('/healthz', (_req, res) => res.json({ ok: true }));

/* ---------------- pages ---------------- */

// index: false so that GET / does not bypass the session check below.
// no-cache on the HTML and JS means a deploy is visible on the next normal
// refresh, rather than needing a hard refresh to clear a stale bundle.
app.use(
  express.static(publicDir, {
    index: false,
    etag: true,
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    }
  })
);

app.get('/login', (req, res) => {
  if(req.query.demo==='1')void demoMilestone(req,'signup_view');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'login.html'));
});

// Public marketing page.
app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'landing.html'));
});

// Legal pages. Google's OAuth verification requires both to be reachable at
// stable URLs on the same domain as the app.
// The public visibility index. Served from a stored snapshot, so promoting it
// costs nothing per visitor.
app.get('/uae', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'uae.html'));
});

// The regional index. Measured per home market, so it is a separate page
// rather than a filter on the UAE one.
app.get('/mena', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'mena.html'));
});

// Sector deep-dive. Served from the stored study, so no visitor triggers a
// measurement and the page costs nothing to promote.
app.get('/uae/property-developers', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'property-developers.html'));
});

app.get('/api/public/study/:slug', wrap(async (req, res) => {
  const { scoreStudy } = await import('./lib/score.js');
  try {
    const data = await scoreStudy(String(req.params.slug));

    // Named in the disclosure, taken from the data so it cannot drift.
    const clients = await many(
      `SELECT name FROM sector_companies
       WHERE study_id = (SELECT id FROM sector_studies WHERE slug = $1)
         AND active AND (notes->>'commercial_relationship')::boolean IS TRUE
       ORDER BY name`,
      [String(req.params.slug)]
    );

    const payload = { ...data, clients: clients.map((c) => c.name) };
    const tag = `"${new Date(data.cycle).getTime()}-${data.developers.length}"`;
    res.setHeader('ETag', tag);
    res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
    if (req.headers['if-none-match'] === tag) return res.status(304).end();
    res.json(payload);
  } catch (err) {
    res.status(404).json({ error: String(err.message || err) });
  }
}));

app.get('/api/public/mena', wrap(async (req, res) => {
  const { readMena } = await import('./lib/mena.js');
  const data = await readMena();
  const tag = `"${data.updatedAt ? new Date(data.updatedAt).getTime() : 0}-${data.totals.named}"`;
  res.setHeader('ETag', tag);
  res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
  if (req.headers['if-none-match'] === tag) return res.status(304).end();
  res.json(data);
}));

app.get('/api/public/index', wrap(async (req, res) => {
  const { readIndex } = await import('./lib/sectors.js');
  const data = await readIndex({ market: 'AE' });

  // A long cache here served the previous, empty snapshot for half an hour
  // after a successful refresh. Revalidate against the capture time instead,
  // so a refresh is visible immediately while repeat views stay cheap.
  const tag = `"${data.updatedAt ? new Date(data.updatedAt).getTime() : 0}-${data.totals.brands}"`;
  res.setHeader('ETag', tag);
  res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
  if (req.headers['if-none-match'] === tag) return res.status(304).end();
  res.json(data);
}));

for (const page of ['privacy', 'terms', 'about']) {
  app.get(`/${page}`, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicDir, `${page}.html`));
  });
}

// The product itself.
app.get('/quick-start', (req,res) => { if(!req.session?.userId)return res.redirect('/login');res.sendFile(path.join(publicDir,'quick-start.html')); });

app.get('/app', (req, res) => {
  if (!req.session?.userId) return res.redirect('/login');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Lets you confirm which build is actually running.
app.get('/api/version', (_req, res) => {
  res.json({
    startedAt: STARTED_AT,
    mockMode: MOCK,
    notifications: emailConfigured,
    // Whether a customer can connect Google at all. Without this the only
    // symptom is a yellow bar inside the app, which someone has to notice
    // and report.
    googleSignIn: oauthConfigured,
    canonicalHost: CANONICAL_HOST || null,
    dataforseo: Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD),
    stripe: stripeEnabled,
    /**
     * What is actually running.
     *
     * The feature list only tells you what is deployed if every change
     * remembers to append to it, and mine did not: markers were missing while
     * the code was present, so the deployed build looked stale when it was
     * not. Render sets this on every deploy, so it cannot drift.
     */
    commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || 'unknown',
    release: '20261001-onboarding-review-69',
    deployedAt: process.env.RENDER_GIT_COMMIT ? undefined : 'not on Render',

    features: ['landing-page', 'scan-site', 'country-dropdown', 'fanout-queries', 'project-delete',
      'billing', 'annual-plans', 'current-plan-display', 'stripe-mode-recovery', 'upgrade-ux', 'neutral-examples', 'instructional-placeholders', 'engine-picker', 'google-ai-surfaces', 'inline-toggles', 'cycle-report', 'bulk-controls', 'live-cost', 'spend-cap', 'per-site-scheduling', 'run-all', 'cited-ae', 'renamed-cited', 'cost-accuracy', 'failure-reporting', 'engine-field-fix', 'retries', 'mock-visibility', 'canonical-host', 'public-demo', 'model-resolution', 'trends', 'task-board', 'ga4-oauth', 'legal-pages', 'ga4-multi-account', 'scan-fallbacks', 'sticky-project', 'source-classification', 'page-teardown', 'teardown-fallbacks', 'gsc-import', 'gsc-panel', 'list-filters', 'hidden-fix', 'gsc-diagnostics', 'ai-overview-fix', 'landscape', 'landscape-target-fix', 'uae-index', 'mentions-probe', 'target-objects', 'mentions-live', 'beta-feedback', 'index-cache-fix', 'sectors-25-known', 'brands-vs-sources', 'named-vs-cited', 'trial-logging', 'snapshot-compat', 'platform-params', 'notifications', 'notification-log', 'share-images', 'citation-advice', 'rules-fix', 'public-feedback-widget', 'mobile', 'fintech-sector', 'mena-index', 'manual-only', 'coverage-guard', 'arabic-markets', 'locations-probe', 'language-sweep', 'locations-endpoint', 'verified-markets', 'sector-extraction', 'study-loader', 'domains-verified', 'alias-exclusions', 'study-runner', 'exclusion-scope', 'project-vs-corporate', 'ai-overview-async-on', 'study-scoring', 'developers-page', 'delete-actions', 'assignment-emails', 'overdue-chaser', 'email-page-urls', 'source-questions', 'openable-evidence', 'assignee-links', 'assigned-tab', 'live-cycle-feed', 'gemini-country-fix', 'oauth-errors', 'incremental-scopes', 'mobile-nav', 'developers-private', 'shared-footer', 'footer-feedback', 'footer-polish', 'structured-data', 'cross-account-protection', 'gsc-grant-copy', 'risc-probe', 'log-security-events', 'poster-generator', 'buyer-personas', 'persona-fallback', 'api-body-fix', 'persona-layout-grid', 'personas-narrative', 'persona-question-preview', 'questions-unrun', 'questions-by-persona', 'persona-card-questions', 'trademark-tm', 'ai-visibility-copy', 'gsc-connect-prompt', 'internal-accounts', 'aggregated-report', 'page-checks', 'question-filters', 'page-check-errors', 'page-check-picker', 'brand-filter', 'gsc-pagination', 'path-filter', 'site-sections', 'question-dropdowns', 'read-the-answer', 'longer-answers', 'questions-from-topic', 'run-unrun-only', 'run-menu', 'internal-no-limits', 'auto-teardown', 'report-visuals', 'resolve-redirects', 'resolve-retry', 'withdraw-stale-actions', 'source-filter', 'local-listings', 'sources-after-clean', 'prompt-events', 'csv-export', 'mail-diagnostics', 'reask-question', 'session-caveat', 'decline-actions', 'plain-action-labels', 'cited-counts-as-visible', 'interactive-charts', 'duplicate-questions', 'persona-overlap', 'email-verification', 'password-reset', 'signup-limit', 'verify-banner', 'admin-console', 'admin-link', 'danger-contrast', 'signup-flow', 'admin-per-org', 'ga4-error-detail', 'connect-returns-home', 'gsc-disconnect', 'import-room', 'inline-form-fix', 'upgrade-prompt', 'like-for-like-trend', 'grouped-findings', 'seed-verified', 'traffic-in-report', 'render-what-we-compute', 'separate-google-accounts', 'traffic-detail', 'report-cta', 'full-csv', 'report-download', 'answer-dedupe', 'unmeasured-verdict', 'sample-labels', 'city-locations', 'locations-endpoint-live', 'place-types-measured', 'grouped-city-list', 'project-audit', 'ambiguous-brand-names', 'model-tiering', 'method-notes', 'toggle-saves-itself', 'save-checks-response', 'like-for-like-cohort', 'competitor-ambiguity', 'rival-tracking-age', 'comparable-trend', 'cycle-method-notes', 'gsc-connection-fix', 'movers-need-a-sample', 'thin-engine-not-zero', 'formatted-cycle-dates', 'engine-failure-diagnostic', 'engine-circuit-breaker', 'cycle-cost-cap', 'models-check-honest', 'answer-source-urls', 'clean-google-assembly', 'article-brief', 'question-action-bar', 'spend-breakdown', 'intent-pause', 'search-demand-table', 'per-project-models', 'model-change-notes', 'model-tier-groundwork']
  });
});

// Errors surface as JSON rather than taking the service down.
app.use((err, _req, res, _next) => {
  console.error('request failed:', err);
  if (res.headersSent) return;
  if (['ECONNREFUSED','ECONNRESET','57P01','57P02','57P03','53300'].includes(err.code) || /timeout exceeded when trying to connect/i.test(err.message || '')) {
    res.set('Retry-After','3');
    return res.status(503).json({error:'Cited temporarily lost its database connection. Please try again in a moment.'});
  }
  res.status(500).json({ error: 'Something went wrong on our side. Try again in a moment.' });
});

process.on('unhandledRejection', (err) => console.error('unhandled rejection:', err));

const port = process.env.PORT || 3000;
app.listen(port, () => {
  ga4Refresh.start();
  console.log(`Cited listening on ${port}`);
  if (MOCK) {
    console.warn('MOCK_MODE is on. Answers are simulated and no engine is being called.');
  } else if (!process.env.DATAFORSEO_LOGIN) {
    console.warn('MOCK_MODE is off but DATAFORSEO_LOGIN is not set. Every cycle will fail.');
  }
});


