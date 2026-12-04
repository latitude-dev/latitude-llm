import {
  type BillingPeriodKey,
  type BillingUsagePeriod,
  BillingUsagePeriodRepository,
  CENT_TO_MILLS,
  calculateOverageAmountMills,
  type PendingOverageReport,
  PRO_PLAN_CONFIG,
} from "@domain/billing"
import {
  generateId,
  OrganizationId,
  type OrganizationId as OrganizationIdType,
  RepositoryError,
  SqlClient,
  type SqlClientShape,
} from "@domain/shared"
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import type { Operator } from "../client.ts"
import { billingUsagePeriods } from "../schema/billing.ts"

const toDomain = (row: typeof billingUsagePeriods.$inferSelect): BillingUsagePeriod => ({
  organizationId: OrganizationId(row.organizationId),
  planSlug: row.planSlug as BillingUsagePeriod["planSlug"],
  periodStart: row.periodStart,
  periodEnd: row.periodEnd,
  includedCredits: row.includedCredits,
  consumedCredits: row.consumedCredits,
  overageCredits: row.overageCredits,
  reportedOverageCredits: row.reportedOverageCredits,
  overageAmountMills: row.overageAmountMills,
  updatedAt: row.updatedAt,
})

const toPendingReport = (row: typeof billingUsagePeriods.$inferSelect): PendingOverageReport | null => {
  const {
    overageReportFromCredits: fromCredits,
    overageReportToCredits: toCredits,
    overageReportStripeCustomerId: stripeCustomerId,
    overageReportFirstSentAt: firstSentAt,
  } = row
  if (fromCredits === null || toCredits === null || stripeCustomerId === null) return null

  return { fromCredits, toCredits, stripeCustomerId, firstSentAt }
}

const wherePeriod = ({ organizationId, periodStart, periodEnd }: BillingPeriodKey) =>
  and(
    eq(billingUsagePeriods.organizationId, organizationId),
    eq(billingUsagePeriods.periodStart, periodStart),
    eq(billingUsagePeriods.periodEnd, periodEnd),
  )

const wherePendingReport = (key: BillingPeriodKey, report: PendingOverageReport) =>
  and(
    wherePeriod(key),
    eq(billingUsagePeriods.overageReportFromCredits, report.fromCredits),
    eq(billingUsagePeriods.overageReportToCredits, report.toCredits),
    eq(billingUsagePeriods.overageReportStripeCustomerId, report.stripeCustomerId),
  )

const noPendingReport = {
  overageReportFromCredits: null,
  overageReportToCredits: null,
  overageReportStripeCustomerId: null,
  overageReportFirstSentAt: null,
}

const excludedPlanSlug = sql.raw("excluded.plan_slug")
const excludedConsumedCredits = sql.raw("excluded.consumed_credits")
const excludedIncludedCredits = sql.raw("excluded.included_credits")

const PRO_OVERAGE_MILLS_NUMERATOR = PRO_PLAN_CONFIG.overagePriceCentsPerUnit * CENT_TO_MILLS
const PRO_OVERAGE_MILLS_DENOMINATOR = PRO_PLAN_CONFIG.overageCreditsPerUnit

type AppendCreditsInput = Parameters<
  (typeof BillingUsagePeriodRepository)["Service"]["appendCreditsForBillingPeriod"]
>[0]
type FindPeriodInput = Parameters<(typeof BillingUsagePeriodRepository)["Service"]["findOptionalByPeriod"]>[0]
type ReserveOverageReportInput = Parameters<(typeof BillingUsagePeriodRepository)["Service"]["reserveOverageReport"]>[0]
type MarkOverageReportSendingInput = Parameters<
  (typeof BillingUsagePeriodRepository)["Service"]["markOverageReportSending"]
>[0]
type DiscardUnsentOverageReportInput = Parameters<
  (typeof BillingUsagePeriodRepository)["Service"]["discardUnsentOverageReport"]
>[0]
type AcceptOverageReportInput = Parameters<(typeof BillingUsagePeriodRepository)["Service"]["acceptOverageReport"]>[0]

export const BillingUsagePeriodRepositoryLive = Layer.succeed(BillingUsagePeriodRepository, {
  upsert: Effect.fn("dbPostgres.billingUsagePeriod.upsert")(function* (period: BillingUsagePeriod) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    yield* sqlClient.query((db) =>
      db
        .insert(billingUsagePeriods)
        .values({
          id: generateId(),
          organizationId: period.organizationId,
          planSlug: period.planSlug,
          periodStart: period.periodStart,
          periodEnd: period.periodEnd,
          includedCredits: period.includedCredits,
          consumedCredits: period.consumedCredits,
          overageCredits: period.overageCredits,
          reportedOverageCredits: period.reportedOverageCredits,
          overageAmountMills: period.overageAmountMills,
          updatedAt: period.updatedAt,
        })
        .onConflictDoUpdate({
          target: [billingUsagePeriods.organizationId, billingUsagePeriods.periodStart, billingUsagePeriods.periodEnd],
          set: {
            planSlug: period.planSlug,
            includedCredits: period.includedCredits,
            consumedCredits: period.consumedCredits,
            overageCredits: period.overageCredits,
            reportedOverageCredits: period.reportedOverageCredits,
            overageAmountMills: period.overageAmountMills,
            updatedAt: new Date(),
          },
        }),
    )
  }),
  appendCreditsForBillingPeriod: Effect.fn("dbPostgres.billingUsagePeriod.appendCreditsForBillingPeriod")(function* (
    input: AppendCreditsInput,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>

    const initialOverageCredits = Math.max(0, input.creditsDelta - input.persistedIncludedCredits)
    const initialOverageAmountMills = calculateOverageAmountMills(input.planSlug, initialOverageCredits)

    const [result] = yield* sqlClient.query((db) =>
      db
        .insert(billingUsagePeriods)
        .values({
          id: generateId(),
          organizationId: input.organizationId,
          planSlug: input.planSlug,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          includedCredits: input.persistedIncludedCredits,
          consumedCredits: input.creditsDelta,
          overageCredits: initialOverageCredits,
          reportedOverageCredits: 0,
          overageAmountMills: initialOverageAmountMills,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [billingUsagePeriods.organizationId, billingUsagePeriods.periodStart, billingUsagePeriods.periodEnd],
          set: {
            planSlug: excludedPlanSlug,
            includedCredits: excludedIncludedCredits,
            consumedCredits: sql`${billingUsagePeriods.consumedCredits} + ${excludedConsumedCredits}`,
            overageCredits: sql`GREATEST(0::bigint, (${billingUsagePeriods.consumedCredits} + ${excludedConsumedCredits} - ${excludedIncludedCredits})::bigint)`,
            overageAmountMills: sql`
CASE
  WHEN ${excludedPlanSlug} = ${"pro"}
  THEN FLOOR(
    (
      GREATEST(0::bigint, (${billingUsagePeriods.consumedCredits} + ${excludedConsumedCredits} - ${excludedIncludedCredits})::bigint)::numeric
      * (${PRO_OVERAGE_MILLS_NUMERATOR})::numeric
    )
      / (${PRO_OVERAGE_MILLS_DENOMINATOR})::numeric
  )::bigint
ELSE 0::bigint
END`,
            reportedOverageCredits: sql`${billingUsagePeriods.reportedOverageCredits}`,
            updatedAt: new Date(),
          },
        })
        .returning(),
    )

    if (result === undefined) {
      return yield* Effect.fail(
        new RepositoryError({
          cause: new Error("appendCreditsForBillingPeriod expected a persisted row"),
          operation: "billingUsagePeriods.appendCreditsForBillingPeriod",
        }),
      )
    }

    return toDomain(result)
  }),
  findOptionalByPeriod: Effect.fn("dbPostgres.billingUsagePeriod.findOptionalByPeriod")(function* (
    input: FindPeriodInput,
  ) {
    const { organizationId, periodStart, periodEnd } = input
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    const [result] = yield* sqlClient.query((db) =>
      db
        .select()
        .from(billingUsagePeriods)
        .where(
          and(
            eq(billingUsagePeriods.organizationId, organizationId),
            eq(billingUsagePeriods.periodStart, periodStart),
            eq(billingUsagePeriods.periodEnd, periodEnd),
          ),
        )
        .limit(1),
    )

    return result ? toDomain(result) : null
  }),
  findOptionalOverageReportState: Effect.fn("dbPostgres.billingUsagePeriod.findOptionalOverageReportState")(function* (
    input: BillingPeriodKey,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    const [result] = yield* sqlClient.query((db) =>
      db.select().from(billingUsagePeriods).where(wherePeriod(input)).limit(1),
    )

    return result ? { period: toDomain(result), pendingReport: toPendingReport(result) } : null
  }),
  reserveOverageReport: Effect.fn("dbPostgres.billingUsagePeriod.reserveOverageReport")(function* (
    input: ReserveOverageReportInput,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    yield* sqlClient.query((db) =>
      db
        .update(billingUsagePeriods)
        .set({
          overageReportFromCredits: input.report.fromCredits,
          overageReportToCredits: input.report.toCredits,
          overageReportStripeCustomerId: input.report.stripeCustomerId,
          overageReportFirstSentAt: input.report.firstSentAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            wherePeriod(input),
            isNull(billingUsagePeriods.overageReportToCredits),
            eq(billingUsagePeriods.reportedOverageCredits, input.report.fromCredits),
          ),
        ),
    )
  }),
  markOverageReportSending: Effect.fn("dbPostgres.billingUsagePeriod.markOverageReportSending")(function* (
    input: MarkOverageReportSendingInput,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    const claimed = yield* sqlClient.query((db) =>
      db
        .update(billingUsagePeriods)
        .set({
          overageReportFirstSentAt: sql`COALESCE(${billingUsagePeriods.overageReportFirstSentAt}, ${input.sentAt.toISOString()}::timestamptz)`,
          updatedAt: new Date(),
        })
        .where(
          and(
            wherePendingReport(input, input.report),
            eq(billingUsagePeriods.reportedOverageCredits, input.report.fromCredits),
          ),
        )
        .returning({ id: billingUsagePeriods.id }),
    )

    return claimed.length > 0
  }),
  discardUnsentOverageReport: Effect.fn("dbPostgres.billingUsagePeriod.discardUnsentOverageReport")(function* (
    input: DiscardUnsentOverageReportInput,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    yield* sqlClient.query((db) =>
      db
        .update(billingUsagePeriods)
        .set({ ...noPendingReport, updatedAt: new Date() })
        .where(and(wherePendingReport(input, input.report), isNull(billingUsagePeriods.overageReportFirstSentAt))),
    )
  }),
  acceptOverageReport: Effect.fn("dbPostgres.billingUsagePeriod.acceptOverageReport")(function* (
    input: AcceptOverageReportInput,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    yield* sqlClient.query((db) =>
      db
        .update(billingUsagePeriods)
        .set({
          reportedOverageCredits: sql`GREATEST(${billingUsagePeriods.reportedOverageCredits}, ${input.report.toCredits}::integer)`,
          ...noPendingReport,
          updatedAt: new Date(),
        })
        .where(wherePendingReport(input, input.report)),
    )
  }),
  findOptionalCurrent: Effect.fn("dbPostgres.billingUsagePeriod.findOptionalCurrent")(function* (
    organizationId: OrganizationIdType,
  ) {
    const sqlClient = (yield* SqlClient) as SqlClientShape<Operator>
    const now = new Date()
    const [result] = yield* sqlClient.query((db) =>
      db
        .select()
        .from(billingUsagePeriods)
        .where(
          and(
            eq(billingUsagePeriods.organizationId, organizationId),
            lte(billingUsagePeriods.periodStart, now),
            gt(billingUsagePeriods.periodEnd, now),
          ),
        )
        .orderBy(billingUsagePeriods.periodStart)
        .limit(1),
    )

    return result ? toDomain(result) : null
  }),
})
