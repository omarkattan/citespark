import {seedChecks,checkState,attemptRecorder,terminalizeChecks,ledgerSummary,outcomeFor} from '../lib/measurement-ledger.js';
import {projectForSample, configuredRunScope, runScopeProblem} from '../lib/run-scope.js';
import {selectedEntities} from '../lib/quick-start-selection.js';
import { loadRecovery, inheritRecovery, recoveryConfiguration } from '../lib/measurement-recovery.js';
import {matchedRecheckScope} from '../lib/faq-recheck.js';
import { assertMeasurementLocation } from '../lib/measurement-location.js';
import { estimateEngineCosts } from '../lib/measurement-cost.js';
import { requestCounts } from '../lib/measurement-coverage.js';
import { reuseExpansion } from '../lib/measurement-expansion.js';
import { lockMeasurements, measurementSettings, startMeasurement, finishMeasurement, comparableSettings, inheritMeasurement } from '../lib/measurement-batches.js';
import { retrySamples, collectionLimit, possibleTruncation } from '../lib/answer-quality.js';
import 'dotenv/config';
import { many, one, query, pool } from '../db/index.js';
import { askEngine, domainOf, MOCK } from '../lib/dataforseo.js';
import { analyseRun } from '../lib/analyze.js';
import { isWrapper, resolveAll } from '../lib/resolve.js';
import { buildRecommendations, persistRecommendations } from '../lib/recommend.js';
import { hasAnthropic } from '../lib/anthropic.js';
import { budgetForCycle, recordUsage } from '../lib/billing.js';

import { resolveModel, validateRecoveryModels, ENGINES as ENGINE_CFG, ENGINE_IDS } from '../lib/dataforseo.js';

/** Engines are chosen per project. The env var is only a fallback for old rows. */
function enginesFor(project) {
  const chosen = (project.engines?.length ? project.engines : (process.env.ENGINES || 'chatgpt').split(','))
    .map((e) => e.trim())
    .filter((e) => ENGINE_IDS.includes(e));
  return chosen.length ? chosen : ['chatgpt'];
}
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);

async function pooled(items, worker, limit = CONCURRENCY, onError = () => {}) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try {
        await worker(item);
      } catch (err) {
        onError(err);
        console.error('task failed:', err.message);
      }
    }
  });
  await Promise.all(workers);
}

/**
 * Run everything, or only the questions that have never been asked.
 *
 * "only" is for the common case of adding questions after a cycle: nobody
 * wants to pay to re-ask the sixty that already have answers.
 *
 * A partial run joins the most recent cycle rather than starting its own.
 * Its own cycle would produce a trend point measured over eight questions
 * where the one before it covered sixty, and that shows up as a collapse or
 * a spike that never happened.
 */
export async function runCycleForProject(projectId, options = {}) {
  if (options.previewRecovery) return collectProject(projectId, options, () => {});
  const release = await lockMeasurements(projectId);
  let batch;
  try {
    return await collectProject(projectId, options, value => { batch = value; });
  } catch (err) {
    if (batch) {
      await terminalizeChecks(pool,batch.id,String(err.message||err)).catch(()=>{});
      await query('UPDATE measurement_batches SET failure_detail=$2 WHERE id=$1',[batch.id,String(err.message||err)]).catch(()=>{});
      await finishMeasurement(batch.id, 'failed');
      const {notify}=await import('../lib/notify.js');
      void notify({kind:'problem',title:'Measurement needs recovery',subject:`Cited: measurement ${batch.id} failed`,lead:'Saved answers are retained. Review the incomplete checks before retrying.',rows:[['Project',String(projectId)],['Measurement',String(batch.id)],['Error',String(err.message||err)]]});
    }
    await query(`DELETE FROM quick_start_reports q WHERE q.project_id=$1 AND q.completed_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.project_id=q.project_id AND r.created_at>=q.started_at)`,[projectId]).catch(()=>{});
    throw err;
  } finally { await release(); }
}
async function collectProject(projectId, { cycleDate, onProgress, only = null, force = false, recoverFrom = null, previewRecovery = false, sample = null, confirmedScope = null } = {}, registerBatch) {
  if ((recoverFrom && only) || (previewRecovery && !recoverFrom)) throw new Error('Recovery cannot be combined with a partial scan.');
  let project = await one('SELECT * FROM projects WHERE id = $1', [projectId]);
  if (!project) throw new Error(`No project ${projectId}`);
  project = projectForSample(project, sample);
  if (!project) throw new Error('The selected measurement engine changed.');
  const saved = recoverFrom ? await recoveryConfiguration(pool,project,recoverFrom) : null;
  if(saved?.child)return {alreadyRecovered:true,measurementId:saved.child.id,status:saved.child.status,retry:0,reason:'A recovery already exists. Open that measurement to review any remaining checks.'};
  if(saved)project=saved.project;
  await assertMeasurementLocation({ ...project, engines: enginesFor(project) });

  const latest = (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [projectId]))?.d;

  const cycle =
    cycleDate ||
    (only === 'unrun' && latest
      ? new Date(latest).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10));

  const prompts = saved?.prompts || (
    only === 'unrun'
      ? await many(
          `SELECT p.* FROM prompts p
           WHERE p.project_id = $1 AND p.active
             AND NOT EXISTS (SELECT 1 FROM reporting_runs r WHERE r.project_id = $1 AND r.prompt_id = p.id AND r.ok)
           ORDER BY p.id`,
          [projectId]
        )
      : await many('SELECT * FROM prompts WHERE project_id = $1 AND active', [projectId]));

  if (!prompts.length) {
    return {
      runs: 0,
      spend: 0,
      recommendations: 0,
      cycle,
      nothingToDo: true,
      reason: only === 'unrun' ? 'Every active question has already been asked.' : 'This site has no active questions.'
    };
  }
  let entities = saved?.entities || selectedEntities(project,await many('SELECT * FROM entities WHERE project_id = $1', [projectId]));

  /**
   * Record a material change in what is being measured, before measuring it.
   *
   * A trend is only a trend if the thing underneath it held still. One project
   * grew from 209 measured answers to 1,324 across eight cycles and its rate
   * halved, which read as a decline and was mostly the question set. Nothing
   * anywhere recorded that the set had changed, so there was no way to know
   * from the chart. Ten percent is the threshold: below that the wobble is
   * not worth a note, above it the reader needs to be told.
   */
  const priorCycle = await one(
    `SELECT COUNT(DISTINCT r.prompt_id)::int AS questions, MAX(r.run_index) + 1 AS runs
     FROM reporting_runs r
     WHERE r.project_id = $1 AND r.ok
       AND r.cycle_date = (SELECT MAX(cycle_date) FROM reporting_runs WHERE project_id = $1)`,
    [projectId]
  );

  if (priorCycle?.questions && !recoverFrom) {
    const grew = Math.abs(prompts.length - priorCycle.questions) / priorCycle.questions;
    const runsChanged = priorCycle.runs && priorCycle.runs !== project.runs_per_cycle;
    const parts = [];
    if (grew >= 0.1) parts.push(`questions ${priorCycle.questions} to ${prompts.length}`);
    if (runsChanged) parts.push(`runs per question ${priorCycle.runs} to ${project.runs_per_cycle}`);
    if (parts.length) {
      await query(
        `INSERT INTO method_notes (project_id, note, detail) VALUES ($1,$2,$3)`,
        [
          projectId,
          `What is measured changed: ${parts.join(', ')}`,
          'Cycles either side of this point are not directly comparable on the full question set. ' +
            'The like-for-like figure covers only questions present in every cycle.'
        ]
      );
    }
  }

  // A plan is a call budget. Trim the cycle to fit rather than overspending,
  // and stop entirely when the month's allowance is gone.
  const budget = await budgetForCycle(project.org_id, {
    questions: prompts.length,
    engines: enginesFor(project),
    runs: project.runs_per_cycle
  });

  // Re-read under the measurement lock before any provider calls. Never silently
  // shorten a confirmed panel, even if permissions or allowance changed.
  if (!recoverFrom) {
    const problem = runScopeProblem(configuredRunScope(project, prompts), budget, confirmedScope);
    if (problem) return {runs:0,spend:0,recommendations:0,cycle,blocked:true,reason:problem};
  }
  if (!budget.ok) {
    console.log(`Cycle skipped for ${project.brand_name}: ${budget.reason}`);
    return { runs: 0, spend: 0, recommendations: 0, cycle, blocked: true, reason: budget.reason };
  }

  /**
   * Price the cycle before running it, and refuse to start an expensive one.
   *
   * A model-selection change once multiplied the per-call price eight-fold,
   * and nothing said so until $27 had gone: the only cost figure appeared
   * after the money was spent. The estimate below uses this project's own
   * most recent per-engine actuals, so a price change shows up here first,
   * as a refusal, not afterwards as a bill.
   *
   * The cap is a ceiling on surprise, not on spending: raise
   * MAX_CYCLE_COST_USD, or pass force, when an expensive cycle is the
   * intention. What it removes is the version nobody chose.
   */
  // Declared here, before the estimate reads it. It was declared further
  // down, after its first use, and every cycle died on a ReferenceError
  // before printing anything - a button that "did nothing".
  const projectModels = project.models || {};
  const { cycleSpendCap = Number(process.env.MAX_CYCLE_COST_USD || 15) } = budget.entitlements;
  const CAP = cycleSpendCap ?? Infinity;
  const priced = await many(
    `SELECT engine, AVG(cost_usd)::float AS per
     FROM reporting_runs
     WHERE project_id = $1 AND cost_usd > 0
       AND cycle_date = (SELECT MAX(cycle_date) FROM reporting_runs WHERE project_id = $1 AND cost_usd > 0)
     GROUP BY engine`,
    [projectId]
  );
  const modelPrices = await many(
    `SELECT engine, model, AVG(cost_usd)::float AS per FROM runs
     WHERE cost_usd > 0 AND model IS NOT NULL
     GROUP BY engine, model HAVING COUNT(*) >= 5`, []);
  const perCall = estimateEngineCosts(budget.engines, ENGINE_CFG, projectModels, priced, modelPrices);

  const chosenModel = {...(saved?.settings.models||{})};
  for (const eng of saved?[]:budget.engines) {
    if (ENGINE_CFG[eng]?.kind === 'llm') {
      chosenModel[eng] = await resolveModel(eng, ENGINE_CFG[eng], projectModels[eng] || null);
    }
  }

  const ceiling = saved?.settings.maxTokens || Number(process.env.MAX_OUTPUT_TOKENS || 2000);
  const settings = saved?.settings || measurementSettings(project, chosenModel, budget.engines, budget.runs, ceiling, entities);
  if(saved && (budget.runs<settings.runs || settings.engines.some(e=>!budget.engines.includes(e))))throw new Error('Your current account cannot run the original measurement scope. Upgrade access or create a clearly labelled new baseline.');
  entities=settings.entities;
  const recovery = recoverFrom ? await loadRecovery(pool, projectId, recoverFrom, prompts, settings) : null;
  if (recovery && recovery.jobs.filter(j=>!j.savedAnswer).length > budget.maxCalls) throw new Error('The remaining allowance cannot cover this recovery. Nothing was requested.');

  const jobs = recovery ? [...recovery.jobs] : [];
  for (const prompt of recovery ? [] : prompts) {
    for (const engine of budget.engines) {
      for (let i = 0; i < budget.runs; i++) {
        jobs.push({ prompt, engine, runIndex: i });
      }
    }
  }
  if (!recovery && jobs.length > budget.maxCalls) jobs.length = budget.maxCalls;
  const expansion = !MOCK && !force && !only && !recovery
    ? await reuseExpansion(pool,projectId,cycle,settings,jobs) : null;
  // Missing model history uses a planning allowance, not a price guarantee.
  const FALLBACK = 0.03;
  const estimate = jobs.filter(j=>!j.savedAnswer&&!j.googleReceipt).reduce((sum, j) => sum + (perCall.get(j.engine) || FALLBACK), 0);

  const capabilities = saved && !MOCK ? await validateRecoveryModels(settings) : [];
  if(previewRecovery&&estimate>CAP&&!force)return {blocked:true,reason:`Recovery estimate $${estimate.toFixed(2)} exceeds the configured $${CAP.toFixed(2)} cap. No checks were requested.`};
  if (previewRecovery) return { capabilities, sourceId: recovery.sourceId, planned: recovery.plan.length,
    retained: recovery.inheritIds.length, retry: recovery.jobs.length-recovery.replay, replay:recovery.replay, unresolved:recovery.jobs.length, reasons: recovery.reasons, estimatedCost: estimate };

  console.log(`Estimated cost: $${estimate.toFixed(2)} (from matching cost history or a planning allowance), ${Number.isFinite(CAP) ? `cap $${CAP.toFixed(2)}` : 'no cycle cap'}`);

  if (estimate > CAP && !force) {
    const reason =
      `Estimated at $${estimate.toFixed(2)}, above the $${CAP.toFixed(2)} cap. ` +
      `Nothing was run and nothing was spent. If this price is intended, raise MAX_CYCLE_COST_USD ` +
      `or run again with --force.`;
    console.log(`Cycle refused for ${project.brand_name}: ${reason}`);
    // A scheduled cycle refused at 3am with only a log line is a silently
    // missed measurement, which is its own kind of surprise. Say so.
    try {
      const { notify } = await import('../lib/notify.js');
      notify({
        kind: 'problem',
        title: 'A cycle was refused on cost',
        subject: `Cited: cycle for ${project.name} refused at $${estimate.toFixed(2)}`,
        lead: 'The estimate exceeded the cap, so nothing ran and nothing was spent. If the price rise is unexpected, check which models are selected before raising the cap.',
        rows: [['Estimated', `$${estimate.toFixed(2)}`], ['Cap', `$${CAP.toFixed(2)}`], ['Site', project.name]]
      });
    } catch { /* the refusal itself must never fail on a mail problem */ }
    return { runs: 0, spend: 0, recommendations: 0, cycle, blocked: true, reason };
  }

  console.log(
    `Cycle ${cycle} for ${project.brand_name}: ${prompts.length} prompts x ${budget.engines.length} engines x ${budget.runs} runs = ${jobs.length} checks` +
      (expansion ? ` (${expansion.reused} saved answers reused)` : '') +
      (budget.trimmed ? ' (trimmed to the remaining monthly allowance)' : '') +
      (MOCK ? ' (MOCK MODE, no spend)' : '')
  );

  if (!budget.entitlements.advanced && budget.entitlements.quickStart.enabled) {
    const claim=await one(`INSERT INTO quick_start_reports(org_id,project_id) VALUES($1,$2) ON CONFLICT(org_id) DO NOTHING RETURNING org_id`,[project.org_id,projectId]);
    if(!claim)throw new Error('Your free Quick Start report has already started.');
  }
  let spend = 0;
  let done = 0;
  let billable = 0;          // what we charge the customer's allowance for
  const failures = new Map(); // engine -> {n, error}
  /**
   * A cycle takes minutes. A bare counter gives someone no reason to believe
   * anything is happening, so the last few questions asked are reported and
   * shown as they land.
   */
  const ownedIds = new Set(entities.filter((e) => e.kind === 'owned').map((e) => e.id));

  const recent = [];
  const noteAsked = (entry) => {
    recent.unshift(entry);
    if (recent.length > 6) recent.pop();
  };

  const report = (extra = {}) =>
    onProgress?.({ done, total: jobs.length, spend, recent: [...recent], ...extra });
  report({ phase: 'asking' });

  /**
   * Stop asking an engine that will not answer.
   *
   * One cycle spent 260 calls on an engine returning rate_limit_exceeded to
   * every one, after retries and backoff had already been applied to each.
   * Nothing stopped it, so the cycle paid for 260 refusals, took far longer
   * than it should have, and produced an engine with 8 answers sitting beside
   * engines with 268 as though the comparison meant something.
   *
   * After this many consecutive refusals, the engine is left alone for the
   * rest of the cycle and recorded as not measured. Absent is not zero, and a
   * gap we can explain beats a number we cannot.
   */
  /**
   * Which model answers, decided once per engine before anything runs.
   *
   * The project's own choice wins, then the environment pin, then scoring.
   * Resolved up front for two reasons: the estimate below can price the
   * model actually being used rather than the engine's blended history, and
   * a change of model between cycles is a method change - the August cycles
   * where the models silently switched cost real money and left no record,
   * so now the record writes itself before the first call is made.
   */
  const batch = await startMeasurement(projectId, cycle,
    settings);
  registerBatch(batch);
  if(expansion)await query('INSERT INTO method_notes(project_id,note,detail) VALUES ($1,$2,$3)',[
    projectId,`Measurement ${batch.id} expanded the engine list`,
    `Reused ${expansion.reused} matching answers from measurement ${expansion.sourceId} within one hour. Original capture times and provider IDs are retained. The expanded report scores them again without a second charge.`
  ]);
  if(recovery)await query('UPDATE measurement_batches SET recovery_of=$2 WHERE id=$1',[batch.id,recovery.sourceId]);
  await query('UPDATE measurement_batches SET collection_plan=$2::jsonb WHERE id=$1',
    [batch.id, JSON.stringify(recovery ? recovery.plan : jobs.map(j=>({prompt_id:j.prompt.id,text:j.prompt.text,source:j.prompt.source,engine:j.engine,run_index:j.runIndex})))]);
  if (recovery) await inheritRecovery(pool, batch, recovery);
  if (only) await inheritMeasurement(batch, batch.settings);
  const fullPlan=(await one('SELECT collection_plan FROM measurement_batches WHERE id=$1',[batch.id]))?.collection_plan;
  const retained=recovery?.retainedRows || (only?await many('SELECT r.* FROM measurement_members m JOIN runs r ON r.id=m.run_id WHERE m.measurement_id=$1',[batch.id]):[]);
  if(fullPlan)await seedChecks(pool,batch,fullPlan,retained);
  let persistenceErrors = 0;

  const priorModels = await many(
    `SELECT engine, MAX(model) AS model FROM reporting_runs
     WHERE project_id = $1 AND ok
       AND cycle_date = (SELECT MAX(cycle_date) FROM reporting_runs WHERE project_id = $1)
     GROUP BY engine`,
    [projectId]
  );
  for (const pm of priorModels) {
    const now = chosenModel[pm.engine];
    // Stored names are often dated snapshots of the alias we ask for, so a
    // prefix match is the honest comparison, not equality.
    if (now && pm.model && !pm.model.startsWith(now) && !now.startsWith(pm.model)) {
      await query('INSERT INTO method_notes (project_id, note, detail) VALUES ($1,$2,$3)', [
        projectId,
        `${pm.engine} model changed: ${pm.model} to ${now}`,
        'Answers before and after this point come from different models, so cross-cycle comparison for this engine carries a model change as well as time.'
      ]);
    }
  }

  const GIVE_UP_AFTER = Number(process.env.ENGINE_GIVE_UP_AFTER || 12);
  const consecutive = new Map();
  const abandoned = new Map();
  const attemptsPerEngine = new Map();

  await pooled(jobs, async (job) => {
    const {prompt,engine,runIndex}=job;
    if (abandoned.has(engine) && !job.googleReceipt && !job.savedAnswer) {
      abandoned.set(engine, abandoned.get(engine) + 1);
      await checkState(pool,batch.id,job,'cancelled','Engine circuit breaker stopped this check before dispatch.');done++;report({phase:'asking'});
      return;
    }

    const asking = { question: prompt.text, engine, run: runIndex + 1, state: 'asking', at: Date.now() };
    noteAsked(asking);
    report({ phase: 'asking' });

    if(!job.savedAnswer)attemptsPerEngine.set(engine, (attemptsPerEngine.get(engine) || 0) + 1);
    await checkState(pool,batch.id,job,'running');
    const answer = job.savedAnswer || await askEngine({
      engine,
      prompt: prompt.text,
      market: project.market,
      locationName: project.location_name,
      model: chosenModel[engine] || null,
      maxTokens: ceiling,
      googleReceipt:job.googleReceipt,
      onAttempt:attemptRecorder(pool,batch.id,job)
    });

    spend += answer.costUsd || 0;

    // A call only costs the customer an allowance check if it either produced
    // an answer or actually cost us money. Charging for a silent failure is
    // both unfair and hides the failure.
    if (!job.savedAnswer && (answer.ok || (answer.costUsd || 0) > 0)) billable++;
    if (!answer.ok) {
      const key = engine;
      const prev = failures.get(key) || { n: 0, error: answer.error };
      failures.set(key, { n: prev.n + 1, error: prev.error || answer.error });

      // A run of refusals with nothing in between is a provider saying no,
      // not a series of unlucky questions.
      const run = (consecutive.get(engine) || 0) + (answer.queuePending ? 0 : 1);
      consecutive.set(engine, run);
      if (run >= GIVE_UP_AFTER) {
        abandoned.set(engine, 0);
        console.log(`Stopped asking ${engine} after ${run} refusals in a row: ${answer.error}`);
      }
    } else {
      consecutive.set(engine, 0);
    }

    const run = await one(
      `INSERT INTO runs (prompt_id, project_id, engine, model, cycle_date, run_index, response_text, ok, error, cost_usd, fan_out_queries, max_output_tokens, no_overview, measurement_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [
        prompt.id,
        projectId,
        engine,
        answer.model,
        cycle,
        runIndex,
        answer.text,
        answer.ok,
        answer.error,
        answer.costUsd || 0,
        answer.fanOut || [],
        collectionLimit(engine, ceiling),
        Boolean(answer.noOverview),
        batch.id
      ]
    );

    await query('UPDATE runs SET citation_evidence=$2::jsonb,created_at=COALESCE($3::timestamptz,created_at) WHERE id=$1',[run.id,JSON.stringify(answer.evidence||null),answer.collectedAt||null]);
    await checkState(pool,batch.id,job,'incomplete',null,run.id);
    if (!answer.ok) {
      await checkState(pool,batch.id,job,answer.queuePending?'incomplete':'failed',answer.error,run.id);
      // A failed call still finished. Returning without counting it left the
      // progress bar stuck and the feed showing a question that never resolved.
      done++;
      asking.state = 'failed';
      report({ phase: 'asking' });
      return;
    }

    const results = await analyseRun({
      text: answer.text,
      entities,
      useModel: false, policy:settings.detection
    });

    for (const r of results) {
      await query(
        `INSERT INTO mentions (run_id, entity_id, mentioned, ordinal, sentiment, snippet)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (run_id, entity_id) DO NOTHING`,
        [run.id, r.entity_id, r.mentioned, r.ordinal, r.sentiment, r.snippet]
      );
    }

    /**
     * Follow any redirect wrapper before storing.
     *
     * Google's AI surfaces cite vertexaisearch.cloud.google.com rather than
     * the publisher, so stored as-is every Google citation is attributed to
     * Google: one invented source with a huge count, and every real one
     * missing. Resolutions are cached, so the same link is followed once.
     */
    let cites = answer.citations || [];
    if (cites.some((c) => isWrapper(c.url))) {
      const resolved = await resolveAll(cites.map((c) => c.url));
      cites = cites.map((c) => {
        const r = resolved.get(c.url);
        // A link we could not follow keeps the honest wrapper. Guessing a
        // publisher would be worse than admitting we do not know.
        if (!r?.resolved) return {...c,originalUrl:c.url,resolutionStatus:'unresolved',metadata:{...c.metadata,resolutionReason:r?.reason||'No verified destination'}};
        return { ...c, originalUrl:c.url,resolutionStatus:'resolved',url: r.url, domain: domainOf(r.url) || c.domain, via: c.domain };
      });
    }

    for (const c of cites) {
      await query('INSERT INTO citations (run_id, domain, url, position,original_url,title,resolution_status,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)', [run.id,c.domain,c.url,c.position,c.originalUrl||c.url,c.title||null,c.resolutionStatus||'direct',JSON.stringify(c.metadata||null)]);
    }

    await checkState(pool,batch.id,job,outcomeFor(answer),null,run.id);
    done++;
    // Mark the same entry answered, so the feed shows a result rather than a
    // list of questions that appear to hang. Whether the brand was named is
    // the interesting part while waiting.
    asking.state = 'answered';
    const ownedResults = results.filter(r => ownedIds.has(r.entity_id));
    asking.named = ownedResults.length ? ownedResults.some(r => r.mentioned) : null;
    report({ phase: 'asking' });
    if (done % 20 === 0) console.log(`  ${done}/${jobs.length} runs complete`);
  }, CONCURRENCY, (err) => { persistenceErrors++; console.error(`Measurement ${batch.id} check persistence/processing failure:`,err.code||'',err.message); });

  await recordUsage(project.org_id, billable, spend);
  await terminalizeChecks(pool,batch.id,'Worker could not finish saving or processing this check. Review attempt evidence before recovery.');
  const coverage=await ledgerSummary(pool,batch.id);
  if(persistenceErrors)await query('UPDATE measurement_batches SET failure_detail=$2 WHERE id=$1',[batch.id,`${persistenceErrors} checks encountered processing or persistence errors.`]);
  if (!done && !recovery?.inheritIds.length) throw new Error('No answer records completed. The prior measurement remains visible.');
  await finishMeasurement(batch.id, coverage.status);
  registerBatch(null);
  if(coverage.status!=='completed'){
   const {notify}=await import('../lib/notify.js');
   void notify({kind:'problem',title:'Measurement finished with gaps',subject:`Cited: measurement ${batch.id} needs recovery`,lead:'Successful answers are saved. Retry only unresolved checks from the measurement archive.',rows:[['Site',project.name],['Measurement',String(batch.id)],['Usable',`${coverage.usable}/${coverage.planned}`],['Unresolved',String(coverage.unresolved)]]});
   const summary={measurementId:batch.id,cycle,runs:done,spend,billable,coverage,partial:true,recommendations:0,reason:'Some checks need recovery. Results are provisional.'};
   if(expansion)summary.expansion=expansion;
   report({phase:'partial',summary});return summary;
  }
  report({ phase: 'thinking' });

  /**
   * Read the pages that shaped this cycle's answers.
   *
   * Without this the report's "what cited pages have in common" section is
   * built from whatever someone clicked, which is a selection rather than a
   * sample. Five pages is a few cents and makes the section mean something.
   * Failure here must not fail the cycle: the measurement is already stored.
   */
  if (!only) {
    try {
      const { teardownTopCited } = await import('../lib/teardown.js');
      const td = await teardownTopCited(project.id, { limit: Number(process.env.TEARDOWN_PER_CYCLE || 5), cycle });
      if (td.torn) console.log(`  read ${td.torn} of the most cited pages`);
    } catch (err) {
      console.warn(`could not read cited pages: ${err.message}`);
    }
  }

  // A rejected field is a bug in our request. It should reach us directly
  // rather than waiting for a customer to report that an engine looks broken.
  const rejected = [...failures.entries()].filter(([, f]) => /invalid field/i.test(f.error || ''));
  if (rejected.length) {
    const { notify } = await import('../lib/notify.js');
    notify({
      kind: 'problem',
      title: `Engine request rejected: ${rejected.map(([e]) => e).join(', ')}`,
      subject: `Cited: ${rejected.map(([e]) => e).join(', ')} rejecting our requests`,
      lead: 'The provider rejected the request itself, so this is a bug on our side rather than an outage. Customers see the surface reporting nothing.',
      rows: rejected.map(([engine, f]) => [engine, `${f.count} failures: ${f.error}`]).concat([['Site', project.name]])
    });
  }



  const failed = [...failures.entries()].map(([engine, f]) => {
    const tried = attemptsPerEngine.get(engine) || f.n;
    return {
      engine,
      count: f.n,
      attempted: tried,
      rate: tried ? f.n / tried : 0,
      error: f.error,
      // A surface failing most of the time is costing you nothing but is also
      // telling you nothing, and it should be switched off rather than endured.
      mostlyBroken: tried >= 5 && f.n / tried >= 0.6
    };
  });
  if (failed.length) {
    console.warn(
      'Failures this cycle: ' + failed.map((f) => `${f.engine} x${f.count} (${f.error})`).join(', ')
    );
  }

  /**
   * An engine we stopped asking is a change in what was measured, so it goes
   * on the record beside the numbers rather than into a log nobody reads. The
   * alternative is a chart where one surface quietly contributes nothing and
   * the reader has no way to know.
   */
  for (const [engine, skipped] of abandoned) {
    const f = failures.get(engine);
    await query('INSERT INTO method_notes (project_id, note, detail) VALUES ($1,$2,$3)', [
      projectId,
      `${engine} was not measured this cycle`,
      `It refused ${GIVE_UP_AFTER} requests in a row, so we stopped asking and skipped the remaining ` +
        `${skipped}. Its answers are missing from this cycle rather than counted as misses. ` +
        `Last error: ${f?.error || 'unknown'}.`
    ]);
    const { notify } = await import('../lib/notify.js');
    notify({
      kind: 'problem',
      title: `${engine} stopped answering during a cycle`,
      subject: `Cited: ${engine} refused ${GIVE_UP_AFTER} requests in a row`,
      lead: 'We stopped asking rather than spending the cycle being turned away. The surface is missing from this cycle, not scoring zero.',
      rows: [['Engine', engine], ['Skipped', String(skipped)], ['Error', f?.error || 'unknown'], ['Site', project.name]]
    });
  }

  report({ phase: 'thinking' });
  const recs = await buildRecommendations(projectId);
  await persistRecommendations(projectId, recs);

  const summary = await summarise(projectId, cycle, {
    runs: done, spend, recs, trimmed: budget.trimmed, estimated: budget.estimateUsd,
    ...requestCounts(jobs.length, attemptsPerEngine), billable, failed
  });
  summary.measurementId = batch.id;
  if(expansion){summary.expansion=expansion;summary.skipped=Math.max(0,summary.skipped-expansion.reused);}
  if (recovery) summary.recovery = {sourceId: recovery.sourceId, retained: recovery.inheritIds.length, requested: jobs.length, reasons: recovery.reasons};
  if (!(await comparableSettings(projectId))) { summary.change = null; summary.delta = null; summary.comparisonReason = 'No comparable change available. Daily charts use the latest completed run per day, and settings must match.'; }
  console.log(
    `Done. ${done}/${jobs.length} usable runs (${billable} billed), $${spend.toFixed(4)} spent, ${recs.length} recommendations.`
  );
  await query('UPDATE quick_start_reports SET completed_at=now() WHERE project_id=$1',[projectId]);
  report({ phase: 'done', summary });
  return summary;
}

/**
 * What actually changed this cycle, in the terms a person cares about:
 * did visibility move, what is new to do, and what did it cost.
 */
async function summarise(projectId, cycle, { runs, spend, recs, trimmed, estimated, planned, attempted, skipped, billable, failed }) {
  const rate = async (cycleDate) => {
    if (!cycleDate) return { rate: null, answers: 0 };
    const row = await one(
      `SELECT COUNT(*)::int AS answers, SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS r
       FROM reporting_runs cr
       JOIN mentions m ON m.run_id = cr.id
       JOIN entities e ON e.id = m.entity_id AND e.kind = 'owned'
       WHERE cr.project_id = $1 AND cr.cycle_date = $2 AND cr.ok`,
      [projectId, cycleDate]
    );
    return { rate: row?.r === null || row?.r === undefined ? null : Number(row.r), answers: Number(row?.answers || 0) };
  };

  const prev = await one(
    'SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1 AND cycle_date < $2',
    [projectId, cycle]
  );

  const measured = await rate(cycle);
  const now = measured.rate;
  const before = (await rate(prev?.d)).rate;

  const topSources = await many(
    `SELECT c.domain, COUNT(*)::int AS n
     FROM citations c JOIN reporting_runs r ON r.id = c.run_id
     WHERE r.project_id = $1 AND r.cycle_date = $2
     GROUP BY c.domain ORDER BY n DESC LIMIT 3`,
    [projectId, cycle]
  );

  const rivals = await many(
    `SELECT e.name, SUM(CASE WHEN m.mentioned THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*),0) AS rate
     FROM reporting_runs r JOIN mentions m ON m.run_id = r.id
     JOIN entities e ON e.id = m.entity_id AND e.kind = 'competitor'
     WHERE r.project_id = $1 AND r.cycle_date = $2 AND r.ok
     GROUP BY e.id ORDER BY rate DESC LIMIT 1`,
    [projectId, cycle]
  );

  const openCount = await one(
    "SELECT COUNT(*)::int AS n FROM recommendations WHERE project_id = $1 AND status = 'open'",
    [projectId]
  );

  return {
    cycle,
    runs,
    spend: Math.round(spend * 1000) / 1000,
    estimated: estimated ?? null,
    planned: planned ?? attempted ?? runs,
    attempted: attempted ?? runs,
    skipped: skipped ?? 0,
    billable: billable ?? runs,
    failed: failed || [],
    trimmed,
    recommendations: recs.length,
    openActions: openCount.n,
    visibility: now,
    measuredAnswers: measured.answers,
    visibilityBefore: before,
    delta: now !== null && before !== null ? now - before : null,
    topActions: recs.slice(0, 3).map((r) => ({ type: r.type, title: r.title, priority: r.priority })),
    topSources,
    topRival: rivals[0] ? { name: rivals[0].name, rate: Number(rivals[0].rate) } : null
  };
}

// Allow: npm run cycle  (all projects)  or  npm run cycle -- 1
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2).filter(Boolean);
  const all = args.includes('--all');
  const force = args.includes('--force');
  const id = args.find((a) => /^\d+$/.test(a));

  // Running every site costs real money, so it has to be asked for explicitly
  // rather than being what happens when the command is typed with no arguments.
  if (!id && !all) {
    console.error('Nothing run. Name a site, or pass --all to run every site with automatic cycles on.\n');
    console.error('  npm run cycle -- 3        one site');
    console.error('  npm run cycle -- --all    every site with auto_cycle on\n');
    const rows = await many('SELECT id, name, auto_cycle FROM projects ORDER BY id');
    for (const r of rows) console.log(`  ${String(r.id).padStart(3)}  ${r.name}${r.auto_cycle ? '' : '   (automatic cycles off)'}`);
    await pool.end();
    process.exit(1);
  }

  const ids = id
    ? [Number(id)]
    : (await many('SELECT id FROM projects WHERE auto_cycle')).map((r) => r.id);

  if (!id) console.log(`Running ${ids.length} site${ids.length === 1 ? '' : 's'} with automatic cycles on.`);
  for (const id of ids) await runCycleForProject(id, { force });
  await pool.end();
}

/**
 * Ask one question again, now.
 *
 * For the case where a stored answer disagrees with what the engine plainly
 * says when you check it by hand. Two things could be true: the measurement
 * was broken, or the engine genuinely varies. Those want different treatment,
 * so this distinguishes them rather than quietly overwriting.
 *
 *   Failed samples are excluded only from the new snapshot. Successful
 *   samples remain evidence even when possibly truncated.
 *
 *   A run that completed and simply did not name the brand is evidence. It is
 *   kept, and the new answer is stored alongside it as another sample.
 */
async function collectRetry(promptId, { engine = null, matched = null } = {}, registerBatch) {
  const prompt = await one(
    `SELECT p.*, pr.id AS project_id FROM prompts p JOIN projects pr ON pr.id = p.project_id WHERE p.id = $1`,
    [promptId]
  );
  if (!prompt) throw new Error('Question not found');

  const project = await one('SELECT * FROM projects WHERE id = $1', [prompt.project_id]);
  // ambiguous_name must travel with the entity or a re-ask would be counted
  // by a different rule from the cycle it sits in.
  const entities = selectedEntities(project,await many('SELECT id, name, aliases, domain, kind, ambiguous_name FROM entities WHERE project_id = $1', [project.id]));
  const ownedIds = new Set(entities.filter((e) => e.kind === 'owned').map((e) => e.id));

  const configured = enginesFor(project);
  if (engine && !configured.includes(engine)) throw new Error('Engine is not enabled for this site');
  const engines = engine ? [engine] : configured;
  if (!engines.length) throw new Error('No engines configured for this site');
  await assertMeasurementLocation({ ...project, engines });

  const cycle =
    (await one('SELECT MAX(cycle_date) AS d FROM reporting_runs WHERE project_id = $1', [project.id]))?.d ||
    new Date().toISOString().slice(0, 10);
  const cycleDay = matched ? new Date().toISOString().slice(0,10) : new Date(cycle).toISOString().slice(0, 10);

  const ceiling = Number(process.env.MAX_OUTPUT_TOKENS || 2000);
  const models = {};
  for (const eng of configured) if (ENGINE_CFG[eng]?.kind === 'llm') models[eng] = await resolveModel(eng, ENGINE_CFG[eng], project.models?.[eng] || null);
  const settings=measurementSettings(project, models, configured, project.runs_per_cycle, ceiling, entities);
  let repeatCounts=Object.fromEntries(engines.map(e=>[e,1]));
  if(matched){
    const scope=await matchedRecheckScope(project,{prompt_id:promptId,question:matched.question,baseline_measurement_id:matched.baselineId},null,{settings});
    if(!scope.eligible)throw new Error(scope.reason);
    repeatCounts=scope.counts;
  }
  const batch = await startMeasurement(project.id, cycleDay, settings);
  registerBatch(batch);
  // A targeted before/after check must never replace a full daily monitoring cohort.
  if(matched)await query("UPDATE measurement_batches SET purpose='faq_recheck' WHERE id=$1",[batch.id]);
  else await inheritMeasurement(batch, batch.settings);

  const results = [];
  let spend = 0;

  const retryJobs=engines.flatMap(eng=>Array.from({length:repeatCounts[eng]||0},(_,index)=>({eng,index})));
  for (const {eng,index} of retryJobs) {
    const budget = await budgetForCycle(project.org_id, { questions: 1, engines: [eng], runs: 1 });
    if (!budget.ok || budget.maxCalls < 1) throw new Error(budget.reason || 'No answer checks available');
    const model = ENGINE_CFG[eng]?.kind === 'llm'
      ? models[eng] : null;
    const existing = await many(
      'SELECT id, ok, response_text, run_index FROM reporting_runs WHERE prompt_id = $1 AND engine = $2 AND cycle_date = $3 ORDER BY run_index',
      [promptId, eng, cycleDay]
    );

    // A broken measurement is replaced; a completed one is kept as evidence.
    const { broken, sound } = retrySamples(existing);

    const answer = await askEngine({
      engine: eng,
      prompt: prompt.text,
      market: project.market,
      locationName: project.location_name,
      model,
      maxTokens: ceiling
    });
    spend += answer.costUsd || 0;
    // Account for the provider call even if later persistence or analysis fails.
    await recordUsage(project.org_id, answer.ok || answer.costUsd > 0 ? 1 : 0, answer.costUsd || 0);

    if (!answer.ok) {
      if(matched)await query(`INSERT INTO runs(prompt_id,project_id,engine,model,cycle_date,run_index,ok,cost_usd,error,measurement_id,max_output_tokens)
        VALUES($1,$2,$3,$4,$5,$6,false,$7,$8,$9,$10)`,[promptId,project.id,eng,answer.model||model,cycleDay,index,answer.costUsd||0,answer.error||'No usable answer',batch.id,collectionLimit(eng,ceiling)]);
      results.push({ engine: eng, ok: false, error: answer.error });
      continue;
    }

    if (broken.length) {
      await query('DELETE FROM measurement_members WHERE measurement_id=$1 AND run_id=ANY($2::int[])', [batch.id, broken.map((r) => r.id)]);
    }

    const runIndex = matched ? index : sound.length ? Math.max(...sound.map((r) => r.run_index)) + 1 : 0;

    const run = await one(
      `INSERT INTO runs (prompt_id, project_id, engine, model, cycle_date, run_index, response_text, ok, cost_usd, error, max_output_tokens, no_overview, measurement_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8,$9,$10,$11,$12) RETURNING id`,
      [promptId, project.id, eng, answer.model || null, cycleDay, runIndex, answer.text, answer.costUsd || 0, answer.error || null, collectionLimit(eng, ceiling), Boolean(answer.noOverview), batch.id]
    );

    const analysed = await analyseRun({ text: answer.text, entities, useModel: hasAnthropic });
    for (const r of analysed) {
      await query(
        `INSERT INTO mentions (run_id, entity_id, mentioned, ordinal, sentiment, snippet)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (run_id, entity_id) DO NOTHING`,
        [run.id, r.entity_id, r.mentioned, r.ordinal, r.sentiment, r.snippet]
      );
    }

    let cites = answer.citations || [];
    if (cites.some((c) => isWrapper(c.url))) {
      const resolved = await resolveAll(cites.map((c) => c.url));
      cites = cites.map((c) => {
        const r = resolved.get(c.url);
        return r?.resolved ? { ...c, url: r.url, domain: domainOf(r.url) || c.domain } : c;
      });
    }
    for (const c of cites) {
      await query('INSERT INTO citations (run_id, domain, url, position) VALUES ($1,$2,$3,$4)', [
        run.id,
        c.domain,
        c.url,
        c.position
      ]);
    }

    results.push({
      engine: eng,
      ok: true,
      named: analysed.length ? analysed.some((r) => r.mentioned && ownedIds.has(r.entity_id)) : null,
      replaced: broken.length,
      keptAlongside: sound.length,
      truncated: possibleTruncation({engine: eng, response_text: answer.text, max_output_tokens: collectionLimit(eng, ceiling)}, ceiling)
    });
  }

  if(matched){
    const prior=await one('SELECT collection_plan FROM measurement_batches WHERE id=$1',[batch.id]);
    const plan=[...(prior?.collection_plan||[]).filter(x=>Number(x.prompt_id)!==Number(promptId)),...retryJobs.map(({eng,index})=>({prompt_id:promptId,engine:eng,run_index:index}))];
    await query('UPDATE measurement_batches SET collection_plan=$2::jsonb WHERE id=$1',[batch.id,JSON.stringify(plan)]);
  }
  await finishMeasurement(batch.id, (matched ? results.length===retryJobs.length&&results.every(r=>r.ok) : results.some(r => r.ok)) ? 'completed' : 'failed');
  registerBatch(null);
  return { measurementId: batch.id, prompt: prompt.text, cycle: cycleDay, spend: Math.round(spend * 10000) / 10000, results };
}

export async function reaskPrompt(promptId, options = {}) {
 const prompt=await one('SELECT project_id FROM prompts WHERE id=$1',[promptId]);
 if (!prompt) throw new Error('Question not found');
 const release=await lockMeasurements(prompt.project_id); let batch;
 try { return await collectRetry(promptId,options,value=>{batch=value;}); }
 catch(err) { if(batch) await finishMeasurement(batch.id,'failed'); throw err; }
 finally { await release(); }
}
