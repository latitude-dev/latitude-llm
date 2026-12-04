import { type ReportBillingOverageResult, reportBillingOverageUseCase } from "@domain/billing"
import { OrganizationId } from "@domain/shared"
import {
  BillingUsagePeriodRepositoryLive,
  SettingsReaderLive,
  StripeBillingProviderLive,
  StripeSubscriptionLookupLive,
  withPostgres,
} from "@platform/db-postgres"
import { createLogger, withTracing } from "@repo/observability"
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

export type ReportBillingOverageActivityResult = ReportBillingOverageResult

export const reportBillingOverage = (
  input: ReportBillingOverageActivityInput,
): Promise<ReportBillingOverageActivityResult> =>
  Effect.runPromise(
    reportBillingOverageUseCase({
      organizationId: OrganizationId(input.organizationId),
      periodStart: new Date(input.periodStart),
      periodEnd: new Date(input.periodEnd),
      snapshotOverageCredits: input.snapshotOverageCredits,
    }).pipe(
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

          if (result.status === "reconciliation-required") {
            logger.error("Billing overage sync stopped: pending report needs reconciliation against Stripe", {
              ...input,
              ...result,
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
      Effect.mapError((cause) => new BillingOverageActivityError({ cause })),
    ),
  )
