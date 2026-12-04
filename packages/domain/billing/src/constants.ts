import { InvalidBillingIdempotencyKeyError } from "./errors.ts"

export const PLAN_SLUGS = ["free", "pro", "enterprise", "self-hosted"] as const

export type PlanSlug = (typeof PLAN_SLUGS)[number]

/** Plans an operator may pin an organization to through a billing override. */
export const OVERRIDABLE_PLAN_SLUGS = ["free", "pro", "enterprise"] as const

export type OverridablePlanSlug = (typeof OVERRIDABLE_PLAN_SLUGS)[number]

export const CENT_TO_MILLS = 10

export const BILLING_OVERAGE_SYNC_THROTTLE_MS = 5 * 60_000 // 5 minutes

// Stripe only guarantees meter event identifier uniqueness for 24 hours; the margin covers clock skew and transit.
export const BILLING_OVERAGE_RESEND_WINDOW_MS = 23 * 60 * 60_000

export const SELF_SERVE_PLAN_SLUGS: readonly PlanSlug[] = ["pro"] as const

export const CHARGEABLE_ACTIONS = ["trace", "eval-scan", "semantic-query", "llm-call"] as const

export type ChargeableAction = (typeof CHARGEABLE_ACTIONS)[number]

/**
 * Flat credit prices at the Pro overage rate ($0.002/credit). `llm-call` and
 * `semantic-query` are authorization estimates and fallbacks when cost cannot be
 * determined — actual generations/embeds bill estimated provider cost through
 * `creditsForLlmGenerationCost` / `creditsForSemanticQueryCost`. Derivation lives
 * in dev-docs/billing.md.
 */
export const ACTION_CREDITS: Record<ChargeableAction, number> = {
  trace: 1,
  "eval-scan": 1,
  "semantic-query": 1,
  "llm-call": 4,
} as const

export const FREE_PLAN_CONFIG = {
  slug: "free" as const,
  selfServe: false,
  includedCredits: 20_000,
  retentionDays: 30,
  overageAllowed: false,
  hardCapped: true,
  priceCents: 0,
  // Per-period sandbox span ceiling (Test Mode abuse guard, not billed). Read
  // through `resolveEffectivePlan`; enforced as a loud ingest refusal.
  spanQuotaPerPeriod: 100_000,
  sandboxActiveCap: 1,
} as const

export const PRO_PLAN_CONFIG = {
  slug: "pro" as const,
  selfServe: true,
  includedCredits: 100_000,
  retentionDays: 90,
  overageAllowed: true,
  hardCapped: false,
  priceCents: 9900,
  overageCreditsPerUnit: 10_000,
  overagePriceCentsPerUnit: 2000,
  spanQuotaPerPeriod: 1_000_000,
  sandboxActiveCap: 1,
} as const

/** Upper bound for `billing_usage_periods.included_credits` (Postgres `integer`). */
export const BILLING_INCLUDED_CREDITS_PG_MAX = 2_147_483_647

export const ENTERPRISE_PLAN_CONFIG = {
  slug: "enterprise" as const,
  selfServe: false,
  includedCredits: Infinity,
  retentionDays: 365,
  overageAllowed: true,
  hardCapped: false,
  priceCents: null as null,
  spanQuotaPerPeriod: Number.POSITIVE_INFINITY,
  sandboxActiveCap: 1,
} as const

/**
 * Retention stamped when billing enforcement is off. Bounded because the ClickHouse
 * span TTL evaluates `toDateTime(start_time) + toIntervalDay(retention_days + 30)`,
 * and `DateTime` runs out in 2106.
 */
export const SELF_HOSTED_RETENTION_DAYS_MIN = 1
export const SELF_HOSTED_RETENTION_DAYS_MAX = 3650

/**
 * Effective plan of any organization on a deployment that does not enforce billing.
 * Unmetered and unbounded: `LAT_BILLING_ENABLED` gates Latitude Cloud's plan limits,
 * so a self-hoster is never rejected at ingest or aged out by a plan's retention.
 */
export const SELF_HOSTED_PLAN_CONFIG = {
  slug: "self-hosted" as const,
  selfServe: false,
  includedCredits: Infinity,
  retentionDays: SELF_HOSTED_RETENTION_DAYS_MAX,
  overageAllowed: true,
  hardCapped: false,
  priceCents: null as null,
  spanQuotaPerPeriod: Number.POSITIVE_INFINITY,
  sandboxActiveCap: 1,
} as const

export type PlanConfig = {
  slug: PlanSlug
  selfServe: boolean
  includedCredits: number
  retentionDays: number
  overageAllowed: boolean
  hardCapped: boolean
  priceCents: number | null
  spanQuotaPerPeriod: number
  /** Max number of *active* sandboxes an org on this plan may have. */
  sandboxActiveCap: number
}

export const PLAN_CONFIGS: Record<PlanSlug, PlanConfig> = {
  free: FREE_PLAN_CONFIG,
  pro: PRO_PLAN_CONFIG,
  enterprise: ENTERPRISE_PLAN_CONFIG,
  "self-hosted": SELF_HOSTED_PLAN_CONFIG,
} as const

export const SANDBOX_SPAN_RETENTION_DAYS = 7

export const SELF_SERVE_PLAN_SLUG_TO_STRIPE_PLAN_NAME: Record<string, PlanSlug> = {
  pro: "pro",
} as const

export const OverageCreditUnit = PRO_PLAN_CONFIG.overageCreditsPerUnit

/** Dollar value of one credit at the Pro overage rate, in mills ($20 per 10k credits = 2 mills). */
export const CREDIT_VALUE_MILLS =
  (PRO_PLAN_CONFIG.overagePriceCentsPerUnit * CENT_TO_MILLS) / PRO_PLAN_CONFIG.overageCreditsPerUnit

export const LLM_GENERATION_BILLING_MARGIN = 1.3

export const SEMANTIC_QUERY_BILLING_MARGIN = 2

/**
 * voyage-4-large embed rate. Voyage models are absent from the `@domain/models`
 * registry, so query-embed cost is priced with this constant against the
 * adapter-reported token count.
 */
export const SEMANTIC_QUERY_EMBED_USD_PER_MILLION_TOKENS = 0.12

const USD_TO_MILLS = 1_000

const creditsForCostWithMargin = (costUsd: number, margin: number): number =>
  Math.max(1, Math.ceil((costUsd * USD_TO_MILLS * margin) / CREDIT_VALUE_MILLS))

/**
 * Credits billed for one LLM generation from its estimated provider cost: a 1.3x
 * margin over cost, converted at the overage credit value, rounded up to an integer
 * with a 1-credit floor.
 */
export const creditsForLlmGenerationCost = (costUsd: number): number =>
  creditsForCostWithMargin(costUsd, LLM_GENERATION_BILLING_MARGIN)

/**
 * Credits billed for one semantic query from its estimated embed cost: same
 * conversion as LLM generations but at a 2x margin.
 */
export const creditsForSemanticQueryCost = (costUsd: number): number =>
  creditsForCostWithMargin(costUsd, SEMANTIC_QUERY_BILLING_MARGIN)

/** Estimated provider cost of one query embed from the adapter-reported token count. */
export const semanticQueryEmbedCostUsd = (tokens: number): number =>
  (tokens * SEMANTIC_QUERY_EMBED_USD_PER_MILLION_TOKENS) / 1_000_000

export const calculateOverageAmountMills = (planSlug: PlanSlug, overageCredits: number) => {
  if (planSlug !== "pro") return 0

  return Math.floor(
    (overageCredits * PRO_PLAN_CONFIG.overagePriceCentsPerUnit * CENT_TO_MILLS) / PRO_PLAN_CONFIG.overageCreditsPerUnit,
  )
}

/**
 * Maps logical plan allowances (including enterprise `Infinity`) to values safe to persist in PG `integer`.
 */
export const persistedIncludedCreditsForPlan = (planSlug: PlanSlug, logicalIncludedCredits: number): number => {
  if (planSlug === "enterprise" || !Number.isFinite(logicalIncludedCredits)) {
    return BILLING_INCLUDED_CREDITS_PG_MAX
  }
  if (logicalIncludedCredits > BILLING_INCLUDED_CREDITS_PG_MAX) {
    return BILLING_INCLUDED_CREDITS_PG_MAX
  }
  return Math.trunc(logicalIncludedCredits)
}

export const buildBillingOverageDedupeKey = (input: {
  organizationId: string
  periodStart: Date
  periodEnd: Date
}): string =>
  `billing:reportOverage:${input.organizationId}:${input.periodStart.toISOString()}:${input.periodEnd.toISOString()}`

export const buildBillingIdempotencyKey = (action: ChargeableAction, parts: readonly string[]): string => {
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0 || part.includes(":")) {
      throw new InvalidBillingIdempotencyKeyError({
        action,
        reason: `parts must be non-empty strings and must not contain ":" (got ${JSON.stringify(part)})`,
      })
    }
  }
  return [action, ...parts].join(":")
}

export const calculatePlanSpendMills = (planSlug: PlanSlug, overageAmountMills: number) => {
  const priceCents = PLAN_CONFIGS[planSlug].priceCents
  if (priceCents === null) return null

  return priceCents * CENT_TO_MILLS + overageAmountMills
}

/**
 * Highest `consumedCredits` value whose projected period spend still fits inside
 * `spendingLimitCents`. Inverse of `calculateOverageAmountMills`. Used by
 * `authorizeBillableAction` to convert the cap into a single integer threshold the
 * spend-reservation port can enforce atomically without re-deriving pricing.
 */
export const calculateMaxAllowedConsumedCreditsForCap = (
  planSlug: PlanSlug,
  includedCredits: number,
  priceCents: number,
  spendingLimitCents: number,
): number => {
  const baseSpendMills = priceCents * CENT_TO_MILLS
  const capMills = spendingLimitCents * CENT_TO_MILLS
  if (baseSpendMills > capMills) return 0

  if (planSlug !== "pro") return Number.MAX_SAFE_INTEGER

  const maxOverageMills = capMills - baseSpendMills
  const maxOverageCredits = Math.floor(
    (maxOverageMills * PRO_PLAN_CONFIG.overageCreditsPerUnit) /
      (PRO_PLAN_CONFIG.overagePriceCentsPerUnit * CENT_TO_MILLS),
  )
  return includedCredits + maxOverageCredits
}

export const calculateMaxReportableOverageCreditsForCap = (
  planSlug: PlanSlug,
  includedCredits: number,
  priceCents: number,
  spendingLimitCents: number,
): number =>
  Math.max(
    calculateMaxAllowedConsumedCreditsForCap(planSlug, includedCredits, priceCents, spendingLimitCents) -
      includedCredits,
    0,
  )

/** TTL for in-memory spend-reservation counters. Comfortably outlasts any single billing period. */
export const BILLING_SPEND_RESERVATION_TTL_SECONDS = 60 * 60 * 24 * 34

export const BILLING_USAGE_EVENTS_RETENTION_DAYS = 60
export const BILLING_USAGE_EVENTS_MONTHS_BACK = 2
export const BILLING_USAGE_EVENTS_MONTHS_AHEAD = 3
export const BILLING_USAGE_EVENTS_MAINTENANCE_CRON_KEY = "billing:maintain-usage-event-partitions"
export const BILLING_USAGE_EVENTS_MAINTENANCE_CRON_PATTERN = "0 2 * * *"
