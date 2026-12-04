# Billing

Billing is application-owned even when Stripe is the self-serve payment processor.

Stripe remains the source of truth for checkout, customer portal, and subscription lifecycle synchronization. Latitude remains the source of truth for plan resolution, included credits, billable action accounting, overage classification, spend-cap enforcement, retention entitlements, and runtime enforcement.

## Plans

The canonical billing catalog lives in `@domain/billing`.

Current plan slugs:

- `free`
- `pro`
- `enterprise`
- `self-hosted`

Plan semantics:

- `free`: hard capped, `20,000` included credits, `30` entitlement retention days
- `pro`: overage allowed, `100,000` included credits, `90` entitlement retention days, optional customer-managed period spending cap
- `enterprise`: manual-only, override-driven included credits and retention by contract
- `self-hosted`: unenforced, unbounded credits, retention from `LAT_TELEMETRY_RETENTION_DAYS`. Not a contract and not selectable as an override — it is what an organization with no override resolves to on a deployment that does not enforce billing (`OVERRIDABLE_PLAN_SLUGS` is the subset an operator may pin). Usage events are still recorded; nothing enforces them

Chargeable actions:

- `trace = 1 credit`
- `eval-scan = 1 credit`
- `semantic-query = cost-based` (flat `1 credit` as authorization estimate and fallback)
- `llm-call = cost-based` (flat `4 credits` as authorization estimate and fallback)

AI work is billed per primitive produced, not per feature-level scan: every hosted LLM
generation is one `llm-call` and every query-time semantic embedding (a query embed
against the search index) is one `semantic-query`, wherever they are produced.
Every live evaluation scan additionally bills the baseline `eval-scan` credit,
regardless of whether the script uses `llm()`, `semanticSimilarity()`, or only
deterministic rules — the AI charges stack on top of it.

### Credit price grounding

One credit is worth `2` mills at the Pro overage rate (`$20` per `10,000` credits =
`$0.002/credit`, `CREDIT_VALUE_MILLS`).

- `llm-call`: each generation bills its **estimated provider cost with a `1.3x`
  margin** (`LLM_GENERATION_BILLING_MARGIN`), converted at the overage credit value
  and rounded **up** to an integer with a 1-credit floor:
  `credits = max(1, ceil(costUsd * 1000 * 1.3 / 2))` (`creditsForLlmGenerationCost`).
  Cost is estimated from the provider-reported token usage priced through the
  `@domain/models` registry (the same catalog that prices customer spans), covering
  input/output/reasoning/cache token rates. Examples: a typical MiniMax M2.5 judge
  call (~`$0.005`) bills 4 credits; a 100k-token-session judge call (~`$0.04`) bills
  26; a Sonnet-tier GEPA proposal (~`$0.30`) bills 195.
  **Fallback**: when the registry has no pricing for the configured model or the
  provider reported no usage (including errored calls), the flat
  `ACTION_CREDITS["llm-call"] = 4` applies. The metering layer logs a warning and
  annotates the active OTel span with `billing.pricing=flat-fallback` (plus action,
  provider, and model) so Datadog can alert on silent registry gaps — keep the
  registry data current for every model configured via `LAT_AI_*`.
- `semantic-query`: each query embedding bills its **estimated provider cost with a
  `2x` margin** (`SEMANTIC_QUERY_BILLING_MARGIN`), converted and rounded the same way
  (`creditsForSemanticQueryCost`). Voyage models are not in the `@domain/models`
  registry, so cost uses the adapter-reported token count priced at the hardcoded
  voyage-4-large rate (`$0.12` per 1M tokens, `SEMANTIC_QUERY_EMBED_USD_PER_TOKEN`).
  **Fallback**: when the adapter reports no token usage, the flat
  `ACTION_CREDITS["semantic-query"] = 1` applies, with the same warning +
  `billing.pricing=flat-fallback` span annotation. Reranking and document-side
  embeddings ride on this charge (document embeds are part of trace ingest and are
  covered by the `trace` credit).
- `eval-scan`: flat 1 credit baseline for every evaluation scan — it prices the
  orchestration (queueing, session loading, sandbox execution, score writes) that
  every scan consumes even when it makes no AI calls.
- `trace`: unchanged; ingest-side document embedding for a typical trace costs well
  under one credit's overage value.

## Effective Plan Resolution

Every organization resolves to one effective billing plan in this order:

1. manual organization billing override
2. `self-hosted` when `LAT_BILLING_ENABLED` is not `true`
3. active or trialing Stripe self-serve subscription mapped by explicit plan slug
4. fallback to `free`

Unknown Stripe plan names fail closed through `UnknownStripePlanError`. The billing domain must never infer `paid => pro`.

**Enforcement is opt-in (`LAT_BILLING_ENABLED`, default `false`).** The published images enforce nothing until a deployment asks for it, so a self-hoster is never rejected at ingest or aged out by a plan's retention (usage events are still recorded, they just gate nothing); **Latitude Cloud sets `LAT_BILLING_ENABLED=true` on every service**, and the plan source reads `self-hosted` in the backoffice wherever it does not. A malformed value in either config var dies as a `BillingConfigurationError` defect rather than falling back, because both silent outcomes — metering a self-hoster, not metering Cloud — are worse than a crash. The override is checked first so an operator can still pin an organization on an unmetered deployment.

## Persistence Model

Better Auth's `subscriptions` table remains the synchronized Stripe-subscription mirror.

Latitude-owned billing persistence covers the parts Stripe does not model for us:

- `billing_overrides`: manual enterprise / support overrides
- `billing_usage_events`: append-only billable event ledger with period-scoped idempotency keys, range-partitioned by `billing_period_start`
- `billing_usage_periods`: per-period consumption, overage, reporting progress, and entitlement snapshot state
- `organizations.settings.billing.spendingLimitCents`: optional Pro spend cap chosen by the customer for the current and future billing periods

Postgres is the authoritative store for metered billing usage. This is intentional even though trace telemetry lives in ClickHouse: billing requires write-time idempotency (`UNIQUE(billing_period_start, idempotency_key)` plus `ON CONFLICT DO NOTHING`) so retries and duplicate trace ingestion for the same resolved billing period cannot double-count. Moving the authoritative ledger to ClickHouse would either require high-cardinality read-time deduplication by idempotency key on every reporting run or accept duplicate billing risk. Postgres owns the short-lived billing ledger and period counters; ClickHouse owns telemetry analytics.

`billing_usage_events` is retained for `60` days. After that window, finalized Stripe invoices and `billing_usage_periods.reported_overage_credits` are the durable billing record. Postgres does not have a native TTL clause like ClickHouse, so the table is range-partitioned by `billing_period_start`; old partitions are dropped instead of deleting row-by-row. Idempotency is scoped to `(billing_period_start, idempotency_key)` because Postgres unique constraints on partitioned tables must include the partition key. Do not use `TRUNCATE` for TTL retention because it removes all rows, including current-period idempotency keys.

Partition maintenance lives in database functions created by the billing partition migration. Workers and workflows call `maintain_billing_usage_events_retention` on boot so the current UTC month exists before the first insert. Workers also run the same function from a daily `02:00` UTC job (`billing:maintainUsageEventPartitions`) so the next three months are created before they are needed and partitions whose full billing-period month is older than `60` days are dropped. The CLI (`pnpm --filter @platform/db-postgres billing:usage-events:maintain`) remains for one-off ops.

`billing_usage_periods` is keyed by `(organization_id, period_start, period_end)`, not just by organization. That lets the app hold several historical periods safely and prevents a new cycle from overwriting the previous one.

Each usage period stores:

- `plan_slug`
- `included_credits`
- `consumed_credits`
- `overage_credits`
- `reported_overage_credits`
- `overage_amount_mills`
- `overage_report_from_credits`, `overage_report_to_credits`, `overage_report_stripe_customer_id`, `overage_report_first_sent_at`: the [pending report](#pending-reports), if any

`overage_amount_mills` stores thousandths of a dollar (`1 = $0.001`) so the Pro overage rate of `$0.002` per credit is represented exactly as `2` mills per credit without using microcent precision.

`reported_overage_credits` tracks how much of the app-owned overage total has already been pushed to Stripe. The worker only reports the delta.

## Billing Periods

Billing periods are resolved from the effective plan source:

- `free`: current UTC calendar month
- `subscription`: Stripe `periodStart` / `periodEnd`
- `override`: current UTC calendar month unless a future contract model replaces it

## Runtime Metering

Billable runtime work is charged through a two-step billing flow: authorize first when the action can still be avoided, then record an append-only usage event once the logical action has happened.

Trace ingestion splits enforcement (HTTP) from attribution (worker):

1. **Admission — `apps/ingest`**: `/v1/traces` resolves the effective plan, runs `checkCreditAvailabilityUseCase` (including **`hardCapped` for Free**), and returns **`402`** when the request itself would overshoot allowances. This gate has a short timeout and fails open on degradation so ingest durability wins over temporary billing dependency issues.
2. **Attribution — `span-ingestion` -> `domain-events` -> `billing` workers**: After spans are durable, the span worker emits `TracesIngested` with a billing snapshot for the resolved plan and period. The domain-events worker fans that into `billing:recordTraceUsageBatch`, and the billing worker meters each distinct `{organizationId, projectId, traceId}` exactly once using `buildBillingIdempotencyKey("trace", …)`.
3. **Trace micro-batching**: the billing worker coalesces trace-usage jobs for the same `{organizationId, periodStart, periodEnd, planSlug, planSource, includedCredits, overageAllowed}` over a `250ms` flush window, or until the pending group reaches `5,000` traces. The batch can include traces from multiple projects because project identity is carried on each trace usage. This reduces hot `billing_usage_periods` row updates while bounding trace-counter lag to the flush window. Expensive AI actions are not batched because they must authorize and reserve spend before execution.
4. **Persistence semantics**: `recordTraceUsageBatchUseCase` inserts append-only usage events with `ON CONFLICT DO NOTHING` on `(billing_period_start, idempotency_key)`, then advances `billing_usage_periods` atomically through `appendCreditsForBillingPeriod` by the number of newly inserted events in the flush. Parallel trace batches therefore preserve correct counters even under concurrent workers.
5. If metering fails **after persistence**, ingest remains available (prioritize telemetry durability): log loudly with org/project/trace context and reconcile or retry idempotently out-of-band—the same trace key stays idempotent once billing dependency is healthy again.

### AI metering scopes

LLM calls and semantic queries are metered at the AI layer, not per feature. The
`createAiLayer` composition in `@platform/ai` wraps every assembled AI service with
`withAIMetering`, which charges against the ambient `AIMeteringScope`
(`@domain/billing/src/ai-metering.ts`) when one is present in context:

- `generate` → one `llm-call` billed at estimated cost x 1.3 (flat 4-credit fallback
  when registry pricing or provider usage is unavailable), recorded on success and on
  `AIError` (the provider call was attempted, tokens may have been consumed — flat
  price, no usage to bill) but not on `AICredentialError`
- `embed` with `inputType: "query"` → one `semantic-query` billed at estimated cost x 2
  (flat 1-credit fallback when the adapter reports no token usage); document embeds and
  rerank are never charged directly — `semanticSimilarity()` in evaluation scripts embeds
  content-addressed documents, so its cost rides on the scan's flat credit

The metering decorator sits **under** `withAICache`, so AI cache hits — which cost no
provider tokens — are never charged.

Without a scope in context, AI calls run unbilled. That is the intended default for
platform-internal work (demo seeding, backoffice tooling); every org-serving AI entry
point must provide a scope. Flows that carry one today: flagger classification and
draft annotations, live evaluations, evaluation alignment/optimization (baseline/
incremental judging, GEPA proposals and candidate evaluation), session analysis,
signal discovery/refresh, taxonomy cluster naming (topic, custom-behavior, and facet
trees), facet projection extraction, and annotation publication enrichment. Known unbilled follow-ups: web/API semantic search (`planSearch` query
embeds — needs out-of-credits UX; the planner already falls back to lexical-only),
the signal-generation agent (`AIAgent` bypasses `withAIMetering`; needs metering on
the agent service itself), and eval/signal previews (free by design for now).

Scope idempotency keys are `{action}:{organizationId}:{...keyParts}:{sequence}` with the
sequence assigned in call order. The first key part is a `BillingMeteringLabel`
(`@domain/billing/src/usage-breakdown.ts`), and `BILLING_METERING_LABEL_CATEGORIES`
maps every label to the product area shown in the usage breakdown, so a new charge
point must register its label there before it can compile. Retries of an operation whose calls replay
deterministically (Temporal activities are keyed by run id + activity id) reproduce the
same keys and dedupe; runs whose call order is not deterministic (GEPA's parallel judge
fan-out) rely on the 24h AI cache to make retried calls free instead.

Canonical charge points:

- trace ingest metering: `apps/workers/src/workers/span-ingestion.ts` emits `TracesIngested`, `apps/workers/src/workers/domain-events.ts` routes billing work, and `apps/workers/src/workers/billing.ts` records once per distinct trace id using `trace:{organizationId}:{projectId}:{traceId}`
- LLM flagger classification and annotation: `apps/workflows/src/activities/flagger-session-activities.ts` meters the classifier per call under a `flagger-classify` activity scope; `draftSessionFlaggerAnnotation` runs the anchor dedup first so a re-detected issue never authorizes, then meters the fallback annotator per call under a `flagger:{flaggerSlug}:{sessionId}:{contentHash}` scope
- live evaluations: `packages/domain/evaluations/src/use-cases/live/run-live-evaluation.ts` — every scan records the baseline `eval-scan` credit after execution; `llm()`-capable scripts authorize one `llm-call` (the larger estimate) and meter each generation and query embed on top under a `live-eval` scope
- evaluation alignment and GEPA optimization: `apps/workflows/src/activities/evaluation-alignment-activities.ts` and `evaluation-optimization-activities.ts`, metered per call under per-activity scopes
- session analysis: `apps/workflows/src/activities/analyze-session-activities.ts` (`analyzeSessionActivity`), metered under a `session-analysis` activity scope
- signal discovery, promotion, refresh, and taxonomy naming: `signal-discovery-activities.ts` (`signal-assign`), `apps/workers/src/workers/signals.ts` promotion and refresh handlers (`signal-promotion`, `signal-refresh`), `taxonomy-naming-activities.ts` (`taxonomy-name`, on all three branches: topic, custom-behavior, and facet)
- facet projection extraction: `taxonomy-gardening-activities.ts` (`taxonomy-facet-extract`) — one generation per sampled session, the taxonomy's heaviest AI spend. Extraction runs `FACET_EXTRACTION_CONCURRENCY` calls at a time, so its keys are not order-stable across retries; that undercharges the unflushed tail (a reused key dedupes to "already charged") rather than double-charging it, and work already cached in `taxonomy_facet_projections` is skipped instead of re-extracted
- annotation publication enrichment: `annotation-publication-activities.ts` (`annotation-enrich`)

Expensive flows still authorize (and cap-reserve) **one** flat-estimate `llm-call` at
the boundary before any AI work starts; per-call metering then records the exact
cost-based credits for what actually ran. A flow that makes several calls, or a call
that costs more than the estimate, can therefore overshoot a cap by the calls in one
flow — the same intentional coarseness as the trace ingest gate.

Retries must not double-charge. Idempotency is enforced by `billing_usage_events` on `(billing_period_start, idempotency_key)` and use-case fallback behavior that re-reads the same period snapshot when an event already exists.

## Free Cap Enforcement

Free organizations are hard capped.

Enforcement rules:

- chargeable scan and AI work (`llm-call`, `semantic-query`, `eval-scan`) is skipped before execution once no credits remain: expensive flows authorize one `llm-call` at their boundary and bail before doing AI work
- ingest: the **ingest HTTP route** rejects over-limit payloads with **`402`**. Accepted payloads persist first; metering runs afterward inside the ingest worker (`402` semantics use `NoCreditsRemainingError` aligned with metering domain errors).

The system never partially accepts only part of one ingest payload. Do **not** bypass the ingest billing gate—other producers must enqueue `span-ingestion` only after applying the **same credit checks**.

When a billing period first crosses a notify-worthy threshold, the usage write stamps `limitsCrossed` on `BillingUsagePeriodUpdated`:

- free / hard-capped: included credits exhausted — hard stop (`included-credits`)
- Pro (with or without a spend cap): included allotment runs out and metered overage begins — one alert (`overage-started`)
- Pro with a spend cap: configured spend limit reached — separate later alert (`spend-cap`)

A single write may include both `overage-started` and `spend-cap` when the cap sits at the included-credit boundary. The domain-events worker publishes one `notifications:request-billing-limit-notifications` job per kind, which notifies organization owners and admins once per period and limit kind via email and in-app. The billing group is not Slack-routable, so spend and credit status stay off shared channels. Subsequent usage after each crossing does not re-notify.

## Pro Spending Limits

Pro organizations may optionally set `organization.settings.billing.spendingLimitCents` from `/settings/billing`.

The spend cap semantics are:

- it applies only to effective `pro` plans
- it is measured per billing period, using the same Stripe subscription period as Pro credit accounting
- it includes the fixed Pro base subscription price plus the current period's metered overage amount
- the minimum valid cap is the Pro base subscription price, because the base subscription is always billable once the organization is on Pro
- clearing the setting removes the cap and restores normal overage continuation behavior

Enforcement happens inside `authorizeBillableAction`, not in the UI. Before a new billable event is recorded, the billing domain projects the resulting period spend and blocks the action when that projection would exceed the configured cap.

This applies to the same charge points as normal billing metering:

- trace ingest pre-checks
- LLM flagger scans
- live evaluations
- eval generation

Two layers of enforcement run in `authorizeBillableAction`:

1. **Snapshot projection (Postgres)**: reads the current period's `consumedCredits`, computes the projected spend with this action included, and refuses immediately if the projection already exceeds the cap. This catches the simple sequential case.
2. **Atomic spend reservation (Redis)**: when the caller supplies an `idempotencyKey`, the use-case asks the `BillingSpendReservation` port to reserve `creditsRequested` against an in-memory counter for the period, refusing if the resulting reservation total would exceed the cap. The Redis adapter runs this as a single Lua script so concurrent AI-flow callers cannot all race past the snapshot check at the cap boundary. The same `idempotencyKey` reused on retry is a no-op success — matching the period-scoped Postgres usage-event idempotency semantics so worker retries don't double-reserve.

The reservation counter is initialized lazily from the Postgres `consumedCredits` snapshot when the key is missing, so a fresh period or a Redis cold start re-syncs to the authoritative value. The counter is not decremented when the worker writes to Postgres — the reservation already counts that consumption — and the period TTL evicts the key after rollover.

Like the free-plan ingest cap, trace ingestion remains intentionally coarse at the request boundary: the ingest API blocks clearly over-limit requests before accepting them, while already accepted payloads are still metered after persistence. Trace ingest does not use the spend-reservation port; it uses `checkCreditAvailabilityUseCase` against the snapshot only, on the basis that one-credit traces accumulating slightly over the cap is acceptable.

## Overage Reporting

Paid self-serve plans continue after the included allotment is exhausted.

Overage flow:

1. the usage event is recorded in Latitude's billing tables
2. the period recomputes `overage_credits` and `overage_amount_mills`
3. recording usage writes the `BillingUsagePeriodUpdated` outbox event with the latest `overage_credits` and `reported_overage_credits`
4. the domain-events worker publishes `billing-overage:reportOverage` only when the effective source is `subscription` and unreported overage still exists; this job is latest-throttled so hot ingestion replaces the pending snapshot without extending the reporting window
5. `apps/workers/src/workers/billing-overage.ts` starts `billingOverageWorkflow` with the captured snapshot
6. `apps/workflows/src/activities/billing-overage-activities.ts` runs `reportBillingOverageUseCase`, which reserves the unreported interval, sends it to Stripe, and then advances `reported_overage_credits`

The Stripe adapter uses the configured Pro overage price and Stripe billing meter event name. If the overage price item is not already attached to the subscription, the adapter adds it before reporting usage.

If a Pro spend cap is configured, overage reporting is clamped before Stripe sees it. The workflow computes the maximum overage credits that can be reported while keeping `base subscription + metered overage <= spendingLimitCents`, then reports at most that cumulative overage amount. If trace ingestion slightly overshoots because the request-boundary check is intentionally coarse, Latitude eats that small excess; Stripe is not sent meter events that would make the customer pay above the configured spending limit. Expensive billable AI actions still use `authorizeBillableAction` and Redis reservation to block before execution. The clamp applies when a report is reserved: a reserved report is sent unchanged even if the cap is lowered before Stripe accepts it.

### Pending reports

Stripe and Postgres cannot commit together, and a sum meter bills overlapping ranges twice. Each period therefore holds at most one pending report in the `overage_report_*` columns of `billing_usage_periods`: the interval `(from, to]`, the Stripe customer, and the time of the first send.

- The report is reserved in a single conditional update before the meter event is sent. No database lock is held during Stripe calls.
- Every attempt and every concurrent workflow sends the pending report unchanged: same identifier, value, and customer. The event timestamp stays the send time, so a late acceptance is still invoiced. Later usage or a changed spending cap only affects the next interval.
- A Stripe refusal for a duplicate identifier counts as accepted.
- Acceptance advances `reported_overage_credits` and clears the pending report in one update.
- If the counter has moved under a pending report that was never attempted, the report is discarded and the remainder is reserved again. A counter that exactly equals `to` clears the report with a warning.
- The workflow retries for up to `24` hours. A report is never resent `23` hours or more after its first attempt, because Stripe no longer guarantees deduplication. A report that was never attempted has no such limit.

Reporting for a period stops when the resend window has passed, or the counter moved inside or past a report that was attempted. The second case means Stripe has probably been sent overlapping intervals, so the pending row is kept as evidence. Each later run fails without retrying, with `BillingOverageReconciliationRequiredError`, and logs `Billing overage sync failed`.

To list pending reports that are stopped, or were reserved and not yet attempted:

```sql
SELECT organization_id, period_start, period_end, reported_overage_credits,
       overage_report_from_credits, overage_report_to_credits,
       overage_report_stripe_customer_id, overage_report_first_sent_at
FROM latitude.billing_usage_periods
WHERE overage_report_to_credits IS NOT NULL
  AND (overage_report_first_sent_at IS NULL
       OR overage_report_first_sent_at < now() - interval '23 hours'
       OR reported_overage_credits <> overage_report_from_credits);
```

To reconcile a stopped report, find the requests for meter event `{organizationId}:{periodStart}:{periodEnd}:{to}` in the Stripe request logs. Change the row in a single update that clears all four `overage_report_*` columns:

| Evidence | `reported_overage_credits` |
| --- | --- |
| Stripe accepted the event | set to the greater of its current value and `to` |
| Stripe rejected every attempt, or none arrived | leave unchanged |
| Neither can be shown | leave the report pending. If the period must be unblocked, set it as if accepted and record the interval as possibly unbilled |

Never clear the report without advancing the counter unless non-acceptance is shown: the next report would cover the same credits under a different identifier. Fix the cause of a rejection first. If the counter had already moved past `from` and the event was accepted, the credits between `from` and the lower of that counter value and `to` were billed twice and need a credit.

The next usage in the period reports the remainder. If the period receives no more usage, report the remainder manually.

### Reporting switch

`LAT_BILLING_OVERAGE_REPORTING_ENABLED` (default `false`, set for the `workflows` service from `billingOverageReportingEnabled` in `infra/config.ts`) controls whether anything is reserved or sent. While it is off, each overage workflow fails with `OverageReportingDisabledError` and retries for up to `24` hours, so nothing is marked as reported. A period that gets no usage after its workflows time out is not retried again; list unreported periods with:

```sql
SELECT organization_id, period_start, period_end, overage_credits, reported_overage_credits
FROM latitude.billing_usage_periods
WHERE plan_slug = 'pro' AND overage_credits > reported_overage_credits;
```

### Enabling pending reports on a deployment that already reports overage

Releases that predate the `overage_report_*` columns ignore pending reports, so they must never send at the same time as a release that uses them. Production gets there in two steps:

1. Release with `billingOverageReportingEnabled: false`. Old `workflows` tasks stay the only senders until the rollout replaces them, and new tasks defer. Confirm that the `workflows` service has a single completed deployment and that no task of an older revision is still running or stopping.
2. While nothing is sending, check `billingOverageWorkflow` executions that failed, timed out, or were interrupted in open periods against Stripe, and hold every period where Stripe accepted an event beyond `reported_overage_credits`:

    ```sql
    UPDATE latitude.billing_usage_periods
    SET overage_report_from_credits = reported_overage_credits,
        overage_report_to_credits = overage_credits,
        overage_report_stripe_customer_id = :stripe_customer_id,
        overage_report_first_sent_at = 'epoch'
    WHERE organization_id = :organization_id AND period_start = :period_start AND period_end = :period_end
      AND overage_report_to_credits IS NULL AND overage_credits > reported_overage_credits;
    ```

    To release a held period, set `reported_overage_credits` to the highest upper bound Stripe accepted and clear the four `overage_report_*` columns in one update.
3. Within `24` hours of step 1, set `billingOverageReportingEnabled: true` for production and apply it with Pulumi under the [infrastructure deployment rules](./deployment.md). This registers a task definition revision without changing running tasks.
4. Re-run the `production-apply` job of the release from step 1. It copies the latest `workflows` task definition, keeps the release image, and rolls the service. Old and new tasks overlap safely here because the old ones send nothing.
5. Confirm that deferred workflows complete and `reported_overage_credits` advances.

Rolling back to a release without the switch resumes sending that ignores pending reports. Check that no pending report exists first.

## Retention Entitlements

Telemetry and trace-search rows are stamped with the effective plan retention at write time:

- span ingest stamps `retention_days` onto `spans`
- trace search stamps `retention_days` onto `trace_search_documents` and `trace_message_occurrences`
- the `traces` materialized view carries forward `max(retention_days)` from its source spans

ClickHouse TTL enforces physical deletion with a `30` day storage grace buffer:

- `spans`: `start_time + (retention_days + 30 days)`
- `traces`: `min_start_time + (retention_days + 30 days)`
- `trace_search_documents`: `start_time + (retention_days + 30 days)`
- `trace_message_occurrences`: `start_time + (retention_days + 30 days)`

The entitlement value and the physical deletion threshold are intentionally different. The extra `30` day buffer exists so an organization that has fallen past its contracted retention can still upgrade before the data is physically removed.

Retention is stamped at write time, not recomputed retroactively. If an organization downgrades from Pro to Free:

- rows written while the org was on Pro keep `90` stamped retention days
- rows written after the downgrade get `30` stamped retention days

The same applies to `LAT_TELEMETRY_RETENTION_DAYS` (default and maximum `3650`): changing it moves new rows only, and widening it on existing data is an operator-run `ALTER TABLE ... UPDATE retention_days` documented in `docs/deployment/single-host.mdx`. The ceiling exists because the TTL expression casts `start_time` to `DateTime`, whose range ends in 2106.

## Product Surfaces

User-facing billing management lives at `/settings/billing`.

That surface shows:

- effective plan and plan source
- current billing period
- included credits
- consumed credits
- overage credits and amount
- current period spend for priced plans
- optional Pro spending-limit controls and remaining headroom
- self-serve upgrade or billing-portal entry when applicable
- enterprise/manual contract state when applicable

The project sidebar's usage counter opens a popover with the current period's usage breakdown. `getBillingUsageBreakdownUseCase` groups the ledger by project and category through `BillingUsageEventRepository.summarizeByPeriod`: trace rows are `traces`, eval-scan rows are `signals` (evaluations bill under the signals they serve), and AI rows are classified by the metering label in their idempotency key (`billingUsageCategoryFor`); session analysis lands in `behaviors`. Unknown labels land in `other`, and so does any gap between the ledger sum and `consumed_credits`, so the list always adds up to the headline counter. The breakdown reads the ledger directly on open (one grouped scan of the org's current partition), which is why it is only fetched while the popover is open and cached client-side for `30` seconds.

The same numbers are public through `GET /v1/usage` (`getUsage` in `@repo/operations`, so also the `getUsage` MCP tool, `client.usage.get` in both SDKs, and `latitude usage get`): plan, period bounds, the credit position from `getBillingOverviewUseCase`, and the category and project splits. `GET /v1/projects/{projectSlug}/usage` (`getProjectUsage`, `client.projects.usage`, `latitude projects usage`) returns one project's slice of the same breakdown. The web's overview server function and the operation share those two use-cases; only project-name resolution differs (the projects collection in the web, `ProjectRepository.listIncludingDeleted` in the API).

Staff-facing billing support lives in backoffice organization detail.

That surface shows:

- effective plan and source
- Stripe customer/subscription state
- current usage-period summary
- current spend and any customer-managed Pro spend cap
- current override state
- manual override controls for plan, included credits, retention, and notes

## Stripe Boundaries

Better Auth Stripe owns:

- checkout session creation
- billing-portal session creation
- Stripe webhook synchronization into `subscriptions`

Latitude billing code owns:

- explicit plan mapping from Stripe plan name to internal plan slug
- credit accounting
- free-cap enforcement
- Pro spend-cap enforcement
- overage calculations
- retention entitlements
- manual enterprise overrides
