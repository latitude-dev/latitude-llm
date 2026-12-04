import {
  BillingUsagePeriodRepository,
  PRO_PLAN_CONFIG,
  reportBillingOverageUseCase,
  StripeBillingProvider,
  StripeSubscriptionLookup,
} from "@domain/billing"
import { createFakeStripeBillingProvider, createFakeStripeSubscriptionLookup } from "@domain/billing/testing"
import { generateId, OrganizationId, type OrganizationSettings, RepositoryError, SettingsReader } from "@domain/shared"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { billingUsagePeriods } from "../schema/billing.ts"
import { setupTestPostgres } from "../test/in-memory-postgres.ts"
import { withPostgres } from "../with-postgres.ts"
import { BillingUsagePeriodRepositoryLive } from "./billing-usage-period-repository.ts"
import { StripeBillingProviderLive } from "./stripe-billing-provider.ts"

interface MeterEventParams {
  readonly identifier: string
  readonly payload: { readonly stripe_customer_id: string; readonly value: string }
  readonly timestamp: number
}

const stripe = vi.hoisted(() => {
  process.env.LAT_STRIPE_SECRET_KEY = "sk_test_fake"
  process.env.LAT_STRIPE_PRO_OVERAGE_PRICE_ID = "price_overage"
  process.env.LAT_STRIPE_PRO_OVERAGE_METER_EVENT_NAME = "overage"
  return {
    accepted: [] as { params: MeterEventParams; acceptedAt: number }[],
    sent: [] as MeterEventParams[],
    attachedPrices: [] as string[],
    failures: [] as ("before-accept" | "after-accept")[],
  }
})

vi.mock("stripe", async (importOriginal) => {
  const { default: RealStripe } = await importOriginal<typeof import("stripe")>()
  const DEDUPLICATION_MS = 24 * 60 * 60_000

  class FakeStripe {
    static errors = RealStripe.errors
    subscriptions = {
      retrieve: async () => ({ items: { data: stripe.attachedPrices.map((id) => ({ price: { id } })) } }),
    }
    subscriptionItems = {
      create: async ({ price }: { price: string }) => {
        stripe.attachedPrices.push(price)
      },
    }
    billing = {
      meterEvents: {
        create: async (params: MeterEventParams) => {
          stripe.sent.push(params)
          const failure = stripe.failures.shift()
          if (failure === "before-accept") throw new Error("connection refused")

          const duplicate = stripe.accepted.some(
            (event) =>
              event.params.identifier === params.identifier && Date.now() - event.acceptedAt < DEDUPLICATION_MS,
          )
          if (duplicate) {
            throw new RealStripe.errors.StripeInvalidRequestError({
              type: "invalid_request_error",
              message: `An event already exists with identifier ${params.identifier}.`,
            })
          }

          stripe.accepted.push({ params, acceptedAt: Date.now() })
          if (failure === "after-accept") throw new Error("response lost")
        },
      },
    }
  }

  return { default: FakeStripe }
})

const ORGANIZATION_ID = OrganizationId("o".repeat(24))
const PERIOD_START = new Date("2026-05-01T00:00:00.000Z")
const PERIOD_END = new Date("2026-06-01T00:00:00.000Z")
const STARTED_AT = new Date("2026-05-10T00:00:00.000Z")
const HOUR_MS = 60 * 60_000

const pg = setupTestPostgres()

const deferred = () => {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const liveRepository = Effect.runSync(
  Effect.gen(function* () {
    return yield* BillingUsagePeriodRepository
  }).pipe(Effect.provide(BillingUsagePeriodRepositoryLive)),
)

let settings: OrganizationSettings | null = null
const subscriptionLookup = createFakeStripeSubscriptionLookup()

const useCustomer = (stripeCustomerId: string) =>
  subscriptionLookup.subscriptionsByOrganizationId.set(ORGANIZATION_ID, {
    plan: "pro",
    status: "active",
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    stripeCustomerId,
    stripeSubscriptionId: "sub_1",
  })

const report = (snapshotOverageCredits: number, repository = liveRepository, provider = StripeBillingProviderLive) =>
  Effect.runPromise(
    reportBillingOverageUseCase({
      organizationId: ORGANIZATION_ID,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      snapshotOverageCredits,
    }).pipe(
      withPostgres(
        Layer.mergeAll(
          Layer.succeed(BillingUsagePeriodRepository, repository),
          Layer.succeed(StripeSubscriptionLookup, subscriptionLookup.service),
          Layer.succeed(SettingsReader, {
            getOrganizationSettings: () => Effect.succeed(settings),
            getProjectSettings: () => Effect.succeed(null),
          }),
          provider,
        ),
        pg.appPostgresClient,
        ORGANIZATION_ID,
      ),
    ),
  )

const failingCheckpoint: typeof liveRepository = {
  ...liveRepository,
  acceptOverageReport: () => Effect.fail(new RepositoryError({ operation: "accept", cause: new Error("db down") })),
}

const crashBeforeSending: typeof liveRepository = {
  ...liveRepository,
  markOverageReportSending: () => Effect.fail(new RepositoryError({ operation: "mark", cause: new Error("crash") })),
}

const readPeriod = async () => {
  const [row] = await pg.db
    .select()
    .from(billingUsagePeriods)
    .where(eq(billingUsagePeriods.organizationId, ORGANIZATION_ID))
  return row
}

const frozen = (event: MeterEventParams | undefined) => ({ identifier: event?.identifier, payload: event?.payload })

const acceptedValues = () => stripe.accepted.map((event) => Number(event.params.payload.value))

describe("reportBillingOverageUseCase", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(STARTED_AT)
    vi.stubEnv("LAT_BILLING_OVERAGE_REPORTING_ENABLED", "true")
    stripe.accepted.length = 0
    stripe.sent.length = 0
    stripe.attachedPrices.length = 0
    stripe.failures.length = 0
    settings = null
    useCustomer("cus_1")
    await pg.db.delete(billingUsagePeriods)
    await pg.db.insert(billingUsagePeriods).values({
      id: generateId(),
      organizationId: ORGANIZATION_ID,
      planSlug: "pro",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      includedCredits: PRO_PLAN_CONFIG.includedCredits,
      consumedCredits: PRO_PLAN_CONFIG.includedCredits + 150,
      overageCredits: 150,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it("does nothing when the Stripe billing provider is not configured", async () => {
    const unconfigured = createFakeStripeBillingProvider({ configured: false })

    expect(await report(100, liveRepository, Layer.succeed(StripeBillingProvider, unconfigured.service))).toEqual({
      status: "skipped",
      reason: "provider-not-configured",
    })
    expect((await readPeriod())?.overageReportToCredits).toBeNull()
  })

  it("attaches the overage price item, reports the delta, and advances the counter", async () => {
    expect(await report(100)).toEqual({ status: "reported", reportedOverageCredits: 100 })
    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 150 })
    expect(await report(150)).toEqual({ status: "skipped", reason: "already-reported" })

    expect(stripe.attachedPrices).toEqual(["price_overage"])
    expect(acceptedValues()).toEqual([100, 50])
  })

  it("does not bill an interval twice when the counter update fails and usage grows", async () => {
    await expect(report(100, failingCheckpoint)).rejects.toThrow()

    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 150 })
    expect(acceptedValues()).toEqual([100, 50])
  })

  it.each([
    { first: 100, second: 150, expected: [100, 50] },
    { first: 150, second: 100, expected: [150] },
  ])("keeps concurrent reports disjoint when $first reserves before $second", async ({ first, second, expected }) => {
    let reads = 0
    const bothRead = deferred()
    const firstReserved = deferred()
    const racing: typeof liveRepository = {
      ...liveRepository,
      findOptionalOverageReportState: (input) =>
        liveRepository.findOptionalOverageReportState(input).pipe(
          Effect.tap(() => {
            reads += 1
            if (reads === 2) bothRead.resolve()
            return reads <= 2 ? Effect.promise(() => bothRead.promise) : Effect.void
          }),
        ),
      reserveOverageReport: (input) =>
        Effect.promise(() => (input.report.toCredits === first ? Promise.resolve() : firstReserved.promise)).pipe(
          Effect.andThen(liveRepository.reserveOverageReport(input)),
          Effect.tap(() => Effect.sync(() => firstReserved.resolve())),
        ),
    }

    await Promise.all([report(first, racing), report(second, racing)])

    expect(acceptedValues()).toEqual(expected)
    expect((await readPeriod())?.reportedOverageCredits).toBe(150)
  })

  it("resends the frozen event after a lost response and reconciles the duplicate refusal", async () => {
    stripe.failures.push("after-accept")
    await expect(report(100)).rejects.toThrow()
    vi.setSystemTime(new Date(STARTED_AT.getTime() + HOUR_MS))

    expect(await report(100)).toEqual({ status: "reported", reportedOverageCredits: 100 })
    expect(stripe.sent).toHaveLength(2)
    expect(stripe.sent[1]).toMatchObject(frozen(stripe.sent[0]))
    expect(acceptedValues()).toEqual([100])
  })

  it("stops instead of resending once Stripe no longer guarantees deduplication", async () => {
    await expect(report(100, failingCheckpoint)).rejects.toThrow()
    vi.setSystemTime(new Date(STARTED_AT.getTime() + 25 * HOUR_MS))

    expect(await report(150)).toMatchObject({
      status: "reconciliation-required",
      pendingFromCredits: 0,
      pendingToCredits: 100,
    })
    expect(stripe.sent).toHaveLength(1)
    expect(await readPeriod()).toMatchObject({ reportedOverageCredits: 0, overageReportToCredits: 100 })
  })

  it("sends a report that was reserved but never sent, however old it is", async () => {
    await expect(report(100, crashBeforeSending)).rejects.toThrow()
    vi.setSystemTime(new Date(STARTED_AT.getTime() + 72 * HOUR_MS))

    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 150 })
    expect(acceptedValues()).toEqual([100, 50])
  })

  it.each([
    { counter: 60, expected: [90] },
    { counter: 120, expected: [30] },
  ])("replaces a never-attempted report when the counter moved to $counter", async ({ counter, expected }) => {
    await expect(report(100, crashBeforeSending)).rejects.toThrow()
    await pg.db.update(billingUsagePeriods).set({ reportedOverageCredits: counter })

    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 150 })
    expect(acceptedValues()).toEqual(expected)
  })

  it("keeps an attempted report as evidence when the counter passed it", async () => {
    await expect(report(100, failingCheckpoint)).rejects.toThrow()
    await pg.db.update(billingUsagePeriods).set({ reportedOverageCredits: 150 })

    expect(await report(150)).toMatchObject({
      status: "reconciliation-required",
      reportedOverageCredits: 150,
      pendingFromCredits: 0,
      pendingToCredits: 100,
    })
    expect((await readPeriod())?.overageReportToCredits).toBe(100)
  })

  it("clears an attempted report the counter matches exactly and keeps reporting", async () => {
    await expect(report(100, failingCheckpoint)).rejects.toThrow()
    await pg.db.update(billingUsagePeriods).set({ reportedOverageCredits: 100 })

    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 150 })
    expect(acceptedValues()).toEqual([100, 50])
  })

  it("does not send a report when the counter moves just before the send", async () => {
    const overtaken: typeof liveRepository = {
      ...liveRepository,
      markOverageReportSending: (input) =>
        Effect.promise(() => pg.db.update(billingUsagePeriods).set({ reportedOverageCredits: 60 })).pipe(
          Effect.andThen(liveRepository.markOverageReportSending(input)),
        ),
    }

    expect(await report(100, overtaken)).toEqual({ status: "reported", reportedOverageCredits: 100 })

    expect(stripe.sent.map((event) => event.payload.value)).toEqual(["40"])
  })

  it("defers without reserving or sending while reporting is disabled", async () => {
    vi.stubEnv("LAT_BILLING_OVERAGE_REPORTING_ENABLED", "false")
    await expect(report(150)).rejects.toMatchObject({ _tag: "OverageReportingDisabledError" })
    expect(await readPeriod()).toMatchObject({ reportedOverageCredits: 0, overageReportToCredits: null })
    expect(stripe.sent).toEqual([])

    vi.stubEnv("LAT_BILLING_OVERAGE_REPORTING_ENABLED", "true")
    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 150 })
  })

  it("rejects a partially written pending report", async () => {
    await expect(pg.db.update(billingUsagePeriods).set({ overageReportToCredits: 100 })).rejects.toThrow()
  })

  it("stops when the counter moved underneath a pending report", async () => {
    stripe.failures.push("before-accept")
    await expect(report(100)).rejects.toThrow()
    await pg.db.update(billingUsagePeriods).set({ reportedOverageCredits: 60 })

    expect(await report(150)).toMatchObject({ status: "reconciliation-required" })
    expect(acceptedValues()).toEqual([])
  })

  it("keeps a pending event fixed across cap and customer changes", async () => {
    stripe.failures.push("before-accept")
    await expect(report(100)).rejects.toThrow()

    settings = { billing: { spendingLimitCents: PRO_PLAN_CONFIG.priceCents + 24 } }
    useCustomer("cus_2")
    vi.setSystemTime(new Date(STARTED_AT.getTime() + HOUR_MS))

    expect(await report(150)).toEqual({ status: "reported", reportedOverageCredits: 120 })
    expect(stripe.sent[1]).toMatchObject(frozen(stripe.sent[0]))
    expect(stripe.accepted.map(({ params }) => params.payload)).toEqual([
      { stripe_customer_id: "cus_1", value: "100" },
      { stripe_customer_id: "cus_2", value: "20" },
    ])
  })
})
