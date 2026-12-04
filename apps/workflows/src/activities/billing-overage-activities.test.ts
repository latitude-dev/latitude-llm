import { OverageReportingDisabledError, reportBillingOverageUseCase } from "@domain/billing"
import { ApplicationFailure } from "@temporalio/activity"
import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import { reportBillingOverage } from "./billing-overage-activities.ts"

vi.mock("@domain/billing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@domain/billing")>()),
  reportBillingOverageUseCase: vi.fn(),
}))

vi.mock("../clients.ts", () => ({ getPostgresClient: () => ({}) }))

const INPUT = {
  organizationId: "o".repeat(24),
  periodStart: "2026-05-01T00:00:00.000Z",
  periodEnd: "2026-06-01T00:00:00.000Z",
  snapshotOverageCredits: 100,
}

const run = () =>
  reportBillingOverage(INPUT).then(
    () => undefined,
    (error: unknown) => error,
  )

describe("reportBillingOverage activity", () => {
  it("fails without retries when a pending report needs reconciliation", async () => {
    vi.mocked(reportBillingOverageUseCase).mockReturnValue(
      Effect.succeed({
        status: "reconciliation-required",
        reportedOverageCredits: 150,
        pendingFromCredits: 0,
        pendingToCredits: 100,
        pendingFirstSentAt: null,
      }),
    )

    const error = await run()

    expect(error).toBeInstanceOf(ApplicationFailure)
    expect(error).toMatchObject({ nonRetryable: true, type: "BillingOverageReconciliationRequiredError" })
  })

  it("stays retryable while reporting is disabled", async () => {
    vi.mocked(reportBillingOverageUseCase).mockReturnValue(
      Effect.fail(new OverageReportingDisabledError({ organizationId: INPUT.organizationId })),
    )

    const error = await run()

    expect(error).toBeDefined()
    expect(error).not.toBeInstanceOf(ApplicationFailure)
  })
})
