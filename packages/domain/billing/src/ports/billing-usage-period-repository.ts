import type { OrganizationId, RepositoryError, SqlClient } from "@domain/shared"
import { Context, type Effect } from "effect"
import type { PlanSlug } from "../constants.ts"
import type { BillingUsagePeriod } from "../entities/billing-usage-period.ts"

export interface AppendBillingPeriodCreditsInput {
  readonly organizationId: OrganizationId
  readonly periodStart: Date
  readonly periodEnd: Date
  readonly planSlug: PlanSlug
  readonly persistedIncludedCredits: number
  readonly creditsDelta: number
}

export interface BillingPeriodKey {
  readonly organizationId: OrganizationId
  readonly periodStart: Date
  readonly periodEnd: Date
}

/** An overage interval `(fromCredits, toCredits]` that Stripe may or may not have accepted yet. */
export interface PendingOverageReport {
  readonly fromCredits: number
  readonly toCredits: number
  readonly stripeCustomerId: string
  /** `null` until the first attempt to send it, so Stripe cannot hold it. */
  readonly firstSentAt: Date | null
}

export class BillingUsagePeriodRepository extends Context.Service<
  BillingUsagePeriodRepository,
  {
    upsert: (period: BillingUsagePeriod) => Effect.Effect<void, RepositoryError, SqlClient>
    /**
     * Atomically increments `consumedCredits` by `creditsDelta` and recomputes overage aggregates.
     */
    appendCreditsForBillingPeriod: (
      input: AppendBillingPeriodCreditsInput,
    ) => Effect.Effect<BillingUsagePeriod, RepositoryError, SqlClient>
    findOptionalByPeriod: (params: {
      organizationId: OrganizationId
      periodStart: Date
      periodEnd: Date
    }) => Effect.Effect<BillingUsagePeriod | null, RepositoryError, SqlClient>
    findOptionalOverageReportState: (
      input: BillingPeriodKey,
    ) => Effect.Effect<
      { readonly period: BillingUsagePeriod; readonly pendingReport: PendingOverageReport | null } | null,
      RepositoryError,
      SqlClient
    >
    /**
     * Stores `report` only while the period has no pending report and `reportedOverageCredits`
     * still equals `report.fromCredits`; otherwise does nothing. Must be atomic.
     */
    reserveOverageReport: (
      input: BillingPeriodKey & { readonly report: PendingOverageReport },
    ) => Effect.Effect<void, RepositoryError, SqlClient>
    /**
     * Records `sentAt` as the first send of the matching pending report, keeping any earlier value.
     * `false` means the report is no longer pending or the counter left `fromCredits`: do not send it.
     */
    markOverageReportSending: (
      input: BillingPeriodKey & { readonly report: PendingOverageReport; readonly sentAt: Date },
    ) => Effect.Effect<boolean, RepositoryError, SqlClient>
    /** Clears the matching pending report without moving the counter, only if it was never attempted. */
    discardUnsentOverageReport: (
      input: BillingPeriodKey & { readonly report: PendingOverageReport },
    ) => Effect.Effect<void, RepositoryError, SqlClient>
    /**
     * Atomically advances `reportedOverageCredits` to the report's `toCredits` and clears it. Does
     * nothing if that report is no longer pending. Never moves the counter backwards.
     */
    acceptOverageReport: (
      input: BillingPeriodKey & { readonly report: PendingOverageReport },
    ) => Effect.Effect<void, RepositoryError, SqlClient>
    findOptionalCurrent: (
      organizationId: OrganizationId,
    ) => Effect.Effect<BillingUsagePeriod | null, RepositoryError, SqlClient>
  }
>()("@domain/billing/BillingUsagePeriodRepository") {}
