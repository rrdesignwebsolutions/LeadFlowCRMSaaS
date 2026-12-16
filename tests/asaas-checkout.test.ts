import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CheckoutUnavailable, createAccountAsaasCheckout } from "../worker/asaas-checkout"
import type { Env } from "../worker/index"

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Empresa','empresa'),('other','Outra','outra');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
    VALUES('sub','org','trialing','pro',datetime('now','+4 days'));
  `)
  const dbApi = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() { return db.prepare(sql).get(...args as never[]) ?? null },
            async run() {
              const result = db.prepare(sql).run(...args as never[])
              return { meta: { changes: Number(result.changes) } }
            },
          }
        },
      }
    },
  }
  const env = {
    DB: dbApi,
    APP_ORIGIN: "https://sandbox.example.test",
    ASAAS_ENVIRONMENT: "sandbox",
    ASAAS_API_KEY: "test-key",
    ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
  } as unknown as Env
  return { db, env }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("checkout Asaas por empresa", () => {
  it("preserves the trial and reuses an existing checkout rather than creating a duplicate", async () => {
    const { db, env } = setup()
    const original = db.prepare("SELECT period_ends_at FROM subscriptions WHERE organization_id='org'").get()
    const due = db.prepare("SELECT date(period_ends_at,'-3 hours','+1 day') due FROM subscriptions WHERE organization_id='org'").get() as { due: string }
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      id: "checkout-1", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1",
    }))
    vi.stubGlobal("fetch", fetchMock)
    const first = await createAccountAsaasCheckout(env, "org", "pro", "monthly")
    const second = await createAccountAsaasCheckout(env, "org", "pro", "monthly")
    expect(second).toEqual(first)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
      subscription: { cycle: "MONTHLY", nextDueDate: due.due },
      items: [{ value: 219 }],
    })
    expect(db.prepare("SELECT period_ends_at FROM subscriptions WHERE organization_id='org'").get()).toEqual(original)
    await expect(createAccountAsaasCheckout(env, "org", "scale", "monthly")).rejects.toThrow(CheckoutUnavailable)
    db.close()
  })

  it("reserves atomically before contacting Asaas, including concurrent requests", async () => {
    const { db, env } = setup()
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal("fetch", fetchMock)
    const first = createAccountAsaasCheckout(env, "org", "pro", "annual")
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await expect(createAccountAsaasCheckout(env, "org", "pro", "annual")).rejects.toThrow(CheckoutUnavailable)
    expect(db.prepare("SELECT status,amount_cents FROM asaas_checkout_attempts").get()).toMatchObject({ status: "creating", amount_cents: 219000 })
    resolveFetch(Response.json({ id: "checkout-1", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1" }))
    await first
    db.close()
  })

  it("recreates an expired checkout after the user closes the payment window", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
      id: "checkout-1", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1",
      }))
      .mockResolvedValueOnce(Response.json({
        id: "checkout-2", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-2",
      }))
    vi.stubGlobal("fetch", fetchMock)
    await createAccountAsaasCheckout(env, "org", "pro", "monthly")
    db.exec("UPDATE asaas_checkout_attempts SET created_at=datetime('now','-61 minutes')")
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly"))
      .resolves.toEqual({ checkoutUrl: "https://sandbox.asaas.com/checkoutSession/show/checkout-2" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(db.prepare("SELECT status FROM asaas_checkout_attempts ORDER BY status").all())
      .toEqual([{ status: "expired" }, { status: "ready" }])
    db.close()
  })

  it("does not overwrite a different checkout ID recovered while the provider request was in flight", async () => {
    const { db, env } = setup()
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal("fetch", fetchMock)
    const checkout = createAccountAsaasCheckout(env, "org", "pro", "monthly")
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    db.exec("UPDATE asaas_checkout_attempts SET checkout_id='recovered-checkout'")
    resolveFetch(Response.json({ id: "different-checkout", link: "https://sandbox.asaas.com/checkoutSession/show/different-checkout" }))
    await expect(checkout).rejects.toThrow(CheckoutUnavailable)
    expect(db.prepare("SELECT checkout_id,status FROM asaas_checkout_attempts").get())
      .toEqual({ checkout_id: "recovered-checkout", status: "creating" })
    db.close()
  })

  it("blocks retries when the provider result is uncertain but allows retries after a definite rejection", async () => {
    const { db, env } = setup()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("network"))
    vi.stubGlobal("fetch", fetchMock)
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly")).rejects.toThrow(CheckoutUnavailable)
    expect(db.prepare("SELECT status FROM asaas_checkout_attempts").get()).toEqual({ status: "uncertain" })
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly")).rejects.toThrow(CheckoutUnavailable)
    expect(fetchMock).toHaveBeenCalledOnce()
    db.exec("UPDATE asaas_checkout_attempts SET status='failed'")
    fetchMock.mockResolvedValueOnce(new Response("", { status: 400 }))
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly")).rejects.toThrow(CheckoutUnavailable)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_checkout_attempts WHERE status='failed'").get()).toEqual({ count: 2 })
    db.close()
  })

  it("allows a new checkout after an uncertain result has exceeded the provider expiry", async () => {
    const { db, env } = setup()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(Response.json({
        id: "checkout-2", link: "https://sandbox.asaas.com/checkoutSession/show/checkout-2",
      }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly")).rejects.toThrow(CheckoutUnavailable)
    db.exec("UPDATE asaas_checkout_attempts SET created_at=datetime('now','-61 minutes')")
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly"))
      .resolves.toEqual({ checkoutUrl: "https://sandbox.asaas.com/checkoutSession/show/checkout-2" })
    expect(db.prepare("SELECT status FROM asaas_checkout_attempts ORDER BY status").all())
      .toEqual([{ status: "expired" }, { status: "ready" }])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    db.close()
  })

  it("refuses a second subscription and respects the production checkout flag", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    db.exec(`INSERT INTO asaas_billing_subscriptions
      (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
      VALUES('org','sub_123','check_123','pro','monthly',21900)`)
    await expect(createAccountAsaasCheckout(env, "org", "pro", "monthly")).rejects.toThrow(CheckoutUnavailable)
    await expect(createAccountAsaasCheckout({
      ...env,
      ASAAS_ENVIRONMENT: "production",
      ASAAS_ACCOUNT_CHECKOUT_ENABLED: "false",
    }, "org", "pro", "monthly")).rejects.toThrow(CheckoutUnavailable)
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })
})
