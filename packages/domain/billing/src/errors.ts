import { Data } from "effect"

export class UnknownStripePlanError extends Data.TaggedError("UnknownStripePlanError")<{
  readonly planName: string
}> {
  readonly httpStatus = 500
  get httpMessage() {
    return `Unknown Stripe plan name: ${this.planName}`
  }
}

export class NoCreditsRemainingError extends Data.TaggedError("NoCreditsRemainingError")<{
  readonly organizationId: string
  readonly planSlug: string
  readonly action: string
}> {
  readonly httpStatus = 402
  readonly httpMessage = "Billing limit reached for the current billing period"
}

export class UsageEventAlreadyRecordedError extends Data.TaggedError("UsageEventAlreadyRecordedError")<{
  readonly idempotencyKey: string
}> {
  readonly httpStatus = 409
  get httpMessage() {
    return `Usage event already recorded for key: ${this.idempotencyKey}`
  }
}

export class NoSubscriptionFoundError extends Data.TaggedError("NoSubscriptionFoundError")<Record<never, never>> {
  readonly httpStatus = 404
  readonly httpMessage = "No active subscription found for organization"
}

export class OverageReportFailedError extends Data.TaggedError("OverageReportFailedError")<{
  readonly organizationId: string
  readonly cause: unknown
}> {
  readonly httpStatus = 502
  readonly httpMessage = "Failed to report billing overage to Stripe"
}

export class OverageReportingDisabledError extends Data.TaggedError("OverageReportingDisabledError")<{
  readonly organizationId: string
}> {
  readonly httpStatus = 503
  readonly httpMessage = "Billing overage reporting is disabled; the report is deferred"
}

export class AIMeteringRecordError extends Data.TaggedError("AIMeteringRecordError")<{
  readonly organizationId: string
  readonly action: string
  readonly cause: unknown
}> {
  readonly httpStatus = 500
  get httpMessage() {
    return `Failed to record billable AI usage for action "${this.action}"`
  }
}

export class InvalidBillingIdempotencyKeyError extends Data.TaggedError("InvalidBillingIdempotencyKeyError")<{
  readonly action: string
  readonly reason: string
}> {
  readonly httpStatus = 500
  get httpMessage() {
    return `Invalid billing idempotency key for action "${this.action}": ${this.reason}`
  }
}

export class BillingConfigurationError extends Data.TaggedError("BillingConfigurationError")<{
  readonly reason: string
}> {
  readonly httpStatus = 500
  get httpMessage() {
    return `Invalid billing configuration: ${this.reason}`
  }
}
