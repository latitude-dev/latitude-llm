import { type OrganizationId, SettingsReader } from "@domain/shared"
import { Effect } from "effect"
import {
  BILLING_OVERAGE_RESEND_WINDOW_MS,
  calculateMaxReportableOverageCreditsForCap,
  PRO_PLAN_CONFIG,
} from "../constants.ts"
import type { BillingUsagePeriod } from "../entities/billing-usage-period.ts"
import {
  type BillingPeriodKey,
  BillingUsagePeriodRepository,
  type PendingOverageReport,
} from "../ports/billing-usage-period-repository.ts"
import { StripeBillingProvider } from "../ports/stripe-billing-provider.ts"
import { StripeSubscriptionLookup } from "../ports/stripe-subscription-lookup.ts"

export interface ReportBillingOverageInput {
  readonly organizationId: OrganizationId
  readonly periodStart: Date
  readonly periodEnd: Date
  readonly snapshotOverageCredits: number
}

export type ReportBillingOverageResult =
  | { readonly status: "reported"; readonly reportedOverageCredits: number }
  | {
      readonly status: "skipped"
      readonly reason:
        | "period-not-found"
        | "not-pro-plan"
        | "already-reported"
        | "subscription-not-found"
        | "provider-not-configured"
        | "spending-limit-reached"
    }
  | {
      readonly status: "reconciliation-required"
      readonly reportedOverageCredits: number
      readonly pendingFromCredits: number
      readonly pendingToCredits: number
      readonly pendingFirstSentAt: string | null
    }

const skipped = (reason: Extract<ReportBillingOverageResult, { status: "skipped" }>["reason"]) =>
  ({ status: "skipped", reason }) satisfies ReportBillingOverageResult

const reported = (period: BillingUsagePeriod) =>
  ({ status: "reported", reportedOverageCredits: period.reportedOverageCredits }) satisfies ReportBillingOverageResult

const reportableOverageCredits = Effect.fn("billing.reportableOverageCredits")(function* (
  period: BillingUsagePeriod,
  snapshotOverageCredits: number,
) {
  const settingsReader = yield* SettingsReader
  const settings = yield* settingsReader.getOrganizationSettings()
  const spendingLimitCents = settings?.billing?.spendingLimitCents ?? null
  if (spendingLimitCents === null) return snapshotOverageCredits

  return Math.min(
    snapshotOverageCredits,
    calculateMaxReportableOverageCreditsForCap(
      period.planSlug,
      period.includedCredits,
      PRO_PLAN_CONFIG.priceCents,
      spendingLimitCents,
    ),
  )
})

const settlePendingReport = Effect.fn("billing.settlePendingOverageReport")(function* (
  periodKey: BillingPeriodKey,
  period: BillingUsagePeriod,
  pendingReport: PendingOverageReport,
) {
  const { fromCredits, toCredits, firstSentAt } = pendingReport
  const periods = yield* BillingUsagePeriodRepository

  if (period.reportedOverageCredits >= toCredits) {
    // Only a writer that ignores pending reports, such as an older release mid-rollout, gets here.
    yield* Effect.logWarning("Discarding a pending overage report the counter already covers", {
      ...periodKey,
      reportedOverageCredits: period.reportedOverageCredits,
      pendingReport,
    })
    yield* periods.acceptOverageReport({ ...periodKey, report: pendingReport })
    return "discarded" as const
  }

  if (
    period.reportedOverageCredits !== fromCredits ||
    (firstSentAt !== null && Date.now() - firstSentAt.getTime() >= BILLING_OVERAGE_RESEND_WINDOW_MS)
  ) {
    return {
      status: "reconciliation-required",
      reportedOverageCredits: period.reportedOverageCredits,
      pendingFromCredits: fromCredits,
      pendingToCredits: toCredits,
      pendingFirstSentAt: firstSentAt?.toISOString() ?? null,
    } satisfies ReportBillingOverageResult
  }

  if (firstSentAt === null) {
    yield* periods.markOverageReportSending({ ...periodKey, report: pendingReport, sentAt: new Date() })
  }

  const provider = yield* StripeBillingProvider
  yield* provider.recordOverageMeterEvent({
    ...periodKey,
    stripeCustomerId: pendingReport.stripeCustomerId,
    overageCreditsToReport: toCredits - fromCredits,
    cumulativeOverageCredits: toCredits,
  })
  yield* periods.acceptOverageReport({ ...periodKey, report: pendingReport })
  return "sent" as const
})

const reserveNextReport = Effect.fn("billing.reserveOverageReport")(function* (
  periodKey: BillingPeriodKey,
  fromCredits: number,
  toCredits: number,
) {
  const subscriptions = yield* StripeSubscriptionLookup
  const subscription = yield* subscriptions.findOptionalActiveByOrganizationId(periodKey.organizationId)
  if (!subscription?.stripeSubscriptionId || !subscription.stripeCustomerId) {
    return skipped("subscription-not-found")
  }

  const provider = yield* StripeBillingProvider
  const priceItem = {
    organizationId: periodKey.organizationId,
    stripeSubscriptionId: subscription.stripeSubscriptionId,
  }
  if (!(yield* provider.hasOveragePriceItem(priceItem))) {
    yield* provider.attachOveragePriceItem(priceItem)
  }

  const periods = yield* BillingUsagePeriodRepository
  yield* periods.reserveOverageReport({
    ...periodKey,
    report: { fromCredits, toCredits, stripeCustomerId: subscription.stripeCustomerId, firstSentAt: null },
  })
  return null
})

/** Each interval is persisted before it is sent, so retries and concurrent callers cannot report overlapping ranges. */
export const reportBillingOverageUseCase = Effect.fn("billing.reportOverage")(function* (
  input: ReportBillingOverageInput,
) {
  yield* Effect.annotateCurrentSpan("billing.organizationId", input.organizationId)

  const provider = yield* StripeBillingProvider
  if (!(yield* provider.isConfigured())) return skipped("provider-not-configured")

  const periods = yield* BillingUsagePeriodRepository
  const periodKey = {
    organizationId: input.organizationId,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
  }
  let accepted = false

  while (true) {
    const state = yield* periods.findOptionalOverageReportState(periodKey)
    if (!state) return skipped("period-not-found")

    const { period, pendingReport } = state
    if (period.planSlug !== PRO_PLAN_CONFIG.slug) return skipped("not-pro-plan")

    if (pendingReport) {
      const outcome = yield* settlePendingReport(periodKey, period, pendingReport)
      if (outcome === "sent") accepted = true
      else if (outcome !== "discarded") return outcome
      continue
    }

    const targetCredits = yield* reportableOverageCredits(period, input.snapshotOverageCredits)
    if (period.reportedOverageCredits >= targetCredits) {
      if (accepted) return reported(period)
      return skipped(input.snapshotOverageCredits > targetCredits ? "spending-limit-reached" : "already-reported")
    }

    const unavailable = yield* reserveNextReport(periodKey, period.reportedOverageCredits, targetCredits)
    if (unavailable) return accepted ? reported(period) : unavailable
  }
})
