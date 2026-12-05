# GCC AI Search Visibility Index implementation plan
Baseline 371ea01, 5 December 2026. Render cited uses Node/Express, PostgreSQL, session authentication and main-branch automatic deploys. Live read-only inspection confirmed runs, provider_attempts and sector_answers on cited-db. Daily digest, overdue and weekly-cycle resources exist; the blueprint comments out the weekly cycle. Research must never enter those schedules.

## Existing evidence
Projects own prompts (language, cluster, market at project level), entities (competitors/aliases), runs (text, model, cost), mentions (ordinal, sentiment, snippet) and citations. Measurement batches/checks and provider_attempts track dispatch, raw receipts and recovery. Subscriptions, usage_monthly and billing events serve customers. The sector tables already record benchmark cohorts and runs, but their unique keys and recommendations do not encode bilingual equivalence review, immutable prompt releases or a separate budget. Keep both existing studies and customer tables independent. The admin guard checks the internal organization flag; unmetered accounts alone have no admin rights. Add a research-specific reviewer grant control for mutations.
 
Existing question import checks normalized text; editorial semantic review is still required. Name order, positive sentiment and domain references alone cannot establish endorsement. Existing LLM parser may scan result URLs when annotations are missing, so use primary annotation evidence only for research. Preserve candidate URLs and the full response separately. Review source capture and reviewer agreement before estimating accuracy.

## Collection capability at baseline
DataForSEO LLM Responses API, ChatGPT and Perplexity: web search country hint, not a local consumer session. Gemini and Claude: prompt context only; existing adapters omit rejected country field. Google AI Mode/Overviews: provider SERP observation with named location and language; absent overview is distinct from provider failure. Copilot/DeepSeek: no integrated adapter. No direct consumer observations. Adapters preserve returned annotations and search_results when available; absence of retrieval metadata means unknown. Google references require item-specific extraction. Do not mix surfaces or infer retrieval from hyperlinks.

## Build order
1. Freeze a draft v1 bilingual instrument, industry/stage allocations, market assignment and review receipts.
2. Isolate research-only storage, keep raw observations and immutable review history, and reuse admin sessions, CSS and existing onAttempt provider seam.
3. Build paired pilot manifest, independent budget reservations, single-request gate and ambiguity handling. No automatic retries or new cron.
4. Implement conservative evidence scoring, paired descriptive comparisons and an admin review/export dashboard. Draft public previews and report templates only.
5. Exercise isolation, failure gates and reporting with fixtures, deploy additive private routes only, and check production health and access boundaries.

## Initial cost analysis
Successful charged observations over preceding 30 days: ChatGPT 782, average $0.05586; Gemini 621, $0.03229; Perplexity 781, $0.00612. Historical maxima $0.076160, $0.088636, $0.007375 are not contractual ceilings. 360 of each costs an estimated $33.94. Three markets independently crossed would triple it. Smaller diagnostic: six intents (one per industry, two per market), two languages, three engines, three repeats, two periods = 216 new calls, 72 per engine, estimated $6.79. No retries included. Two market-specific intents per country preclude country rankings. Research responses cached from earlier runs count only as parser fixtures, never fresh observations. Use synthetic fixtures first. Freeze model-specific enforceable price ceilings before any dispatch. USD 10 shared across all periods.
