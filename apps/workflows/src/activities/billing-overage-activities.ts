import {
  OverageReportingDisabledError,
  type ReportBillingOverageResult,
  reportBillingOverageUseCase,
} from "@domain/billing"
import { OrganizationId } from "@domain/shared"
import {
  BillingUsagePeriodRepositoryLive,
  SettingsReaderLive,
  StripeBillingProviderLive,
  StripeSubscriptionLookupLive,
  withPostgres,
} from "@platform/db-postgres"
import { createLogger, serializeError, withTracing } from "@repo/observability"
import { ApplicationFailure } from "@temporalio/activity"
import { Data, Effect, Layer } from "effect"
import { getPostgresClient } from "../clients.ts"

const logger = createLogger("workflows-billing-overage")

class BillingOverageActivityError extends Data.TaggedError("BillingOverageActivityError")<{
  readonly cause: unknown
}> {
  readonly httpStatus = 500

  get httpMessage() {
    return "Billing overage activity failed"
  }
}

export type ReportBillingOverageActivityInput = {
  readonly organizationId: string
  readonly periodStart: string
  readonly periodEnd: string
  readonly snapshotOverageCredits: number
}

export type ReportBillingOverageActivityResult = Exclude<
  ReportBillingOverageResult,
  { status: "reconciliation-required" }
>

class BillingOverageReconciliationRequiredError extends Data.TaggedError("BillingOverageReconciliationRequiredError")<{
  readonly report: Extract<ReportBillingOverageResult, { status: "reconciliation-required" }>
}> {
  readonly httpStatus = 500

  get httpMessage() {
    return "Billing overage reporting is stopped until a pending report is reconciled against Stripe"
  }

  override get message() {
    return `${this.httpMessage}: ${JSON.stringify(this.report)}`
  }
}

const reportOverage = Effect.fn("workflows.billing.reportOverage")(function* (
  input: ReportBillingOverageActivityInput,
) {
  const result = yield* reportBillingOverageUseCase({
    organizationId: OrganizationId(input.organizationId),
    periodStart: new Date(input.periodStart),
    periodEnd: new Date(input.periodEnd),
    snapshotOverageCredits: input.snapshotOverageCredits,
  })

  if (result.status === "reconciliation-required") {
    return yield* new BillingOverageReconciliationRequiredError({ report: result })
  }

  return result
})

export const reportBillingOverage = (
  input: ReportBillingOverageActivityInput,
): Promise<ReportBillingOverageActivityResult> =>
  Effect.runPromise(
    reportOverage(input).pipe(
      withPostgres(
        Layer.mergeAll(
          BillingUsagePeriodRepositoryLive,
          SettingsReaderLive,
          StripeBillingProviderLive,
          StripeSubscriptionLookupLive,
        ),
        getPostgresClient(),
        OrganizationId(input.organizationId),
      ),
      withTracing,
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result.status === "reported") {
            logger.info("Billing overage sync completed", {
              organizationId: input.organizationId,
              periodStart: input.periodStart,
              periodEnd: input.periodEnd,
              reportedOverageCredits: result.reportedOverageCredits,
            })
            return
          }

          logger.info("Billing overage sync skipped", {
            organizationId: input.organizationId,
            periodStart: input.periodStart,
            periodEnd: input.periodEnd,
            reason: result.reason,
          })
        }),
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error instanceof OverageReportingDisabledError) {
            logger.warn("Billing overage sync deferred: reporting is disabled", input)
            return
          }
          logger.error("Billing overage sync failed", { ...input, error: serializeError(error) })
        }),
      ),
      Effect.mapError((cause) =>
        cause instanceof BillingOverageReconciliationRequiredError
          ? ApplicationFailure.nonRetryable(cause.message, cause._tag)
          : new BillingOverageActivityError({ cause }),
      ),
    ),
  )
