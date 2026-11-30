import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { createBetterAuth } from "./create-better-auth.ts"
import { sessions, users } from "./schema/better-auth.ts"
import { setupTestPostgres } from "./test/in-memory-postgres.ts"

const pg = setupTestPostgres()
const baseUrl = "http://localhost:3000"

const createAuth = (onMagicLink: (token: string) => void = () => {}) =>
  createBetterAuth({
    client: pg.adminPostgresClient,
    baseUrl,
    secret: "test-secret-with-at-least-32-characters",
    googleClientId: "google-client-id",
    googleClientSecret: "google-client-secret",
    githubClientId: "github-client-id",
    githubClientSecret: "github-client-secret",
    sendMagicLink: async ({ token }) => onMagicLink(token),
    sendInvitationEmail: async () => {},
  })

const verifyMagicLink = (auth: ReturnType<typeof createAuth>, token: string) =>
  auth.handler(
    new Request(`${baseUrl}/auth/magic-link/verify?token=${encodeURIComponent(token)}&callbackURL=%2F`, {
      headers: { origin: baseUrl },
    }),
  )

describe("magic link verification", () => {
  it("does not accept an OAuth state value as a magic link token", async () => {
    const auth = createAuth()
    const victimEmail = "victim@example.com"

    const signIn = await auth.handler(
      new Request(`${baseUrl}/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ provider: "google", callbackURL: "/", additionalData: { email: victimEmail } }),
      }),
    )
    expect(signIn.status).toBe(200)
    const { url } = (await signIn.json()) as { url: string }
    const state = new URL(url).searchParams.get("state")
    if (!state) throw new Error("OAuth sign-in should return a state parameter")

    const response = await verifyMagicLink(auth, state)

    expect(response.headers.get("location")).toContain("error=INVALID_TOKEN")
    expect(response.headers.get("set-cookie") ?? "").not.toContain("session_token")
    const created = await pg.db.select().from(users).where(eq(users.email, victimEmail))
    expect(created).toHaveLength(0)
  })

  it("still signs in with a token issued by the magic link flow", async () => {
    let issuedToken: string | undefined
    const auth = createAuth((token) => {
      issuedToken = token
    })
    const email = "member@example.com"

    const send = await auth.handler(
      new Request(`${baseUrl}/auth/sign-in/magic-link`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ email }),
      }),
    )
    expect(send.status).toBe(200)
    if (!issuedToken) throw new Error("magic link token should have been issued")

    const response = await verifyMagicLink(auth, issuedToken)

    expect(response.headers.get("location")).not.toContain("error=")
    const [user] = await pg.db.select().from(users).where(eq(users.email, email))
    expect(user?.emailVerified).toBe(true)
    const userSessions = await pg.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, user?.id ?? ""))
    expect(userSessions).toHaveLength(1)
  })
})
