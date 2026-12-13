import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import worker, { type Env } from "../worker/index"
import sandbox from "../worker/asaas-sandbox"

function setup() {
  const db = new DatabaseSync(":memory:")
  db.exec(readFileSync(join("migrations", "0046_asaas_events.sql"), "utf8"))
  const dbApi = {
    prepare(sql: string) {
      return {
        async first() { return db.prepare(sql).get() },
        bind(...args: unknown[]) {
          return {
            async run() { return db.prepare(sql).run(...args as never[]) },
          }
        },
      }
    },
  }
  const token = "test-webhook-token-with-32-characters"
  const env = {
    DB: dbApi,
    APP_ORIGIN: "https://sandbox.example.test",
    ASAAS_ENVIRONMENT: "sandbox",
    ASAAS_API_KEY: "sandbox-test-key",
    ASAAS_WEBHOOK_TOKEN: token,
  } as unknown as Env
  const call = (body: string, provided = token, override = env) =>
    worker.fetch(new Request("https://sandbox.example.test/api/billing/webhook/asaas", {
      method: "POST",
      headers: { "asaas-access-token": provided, origin: "https://asaas.example" },
      body,
    }), override, { waitUntil() {} } as ExecutionContext)
  return { db, env, call }
}

describe("webhook Asaas em homologação", () => {
  it("serves the application health route from the isolated worker", async () => {
    const { db, env } = setup()
    const response = await sandbox.fetch(
      new Request("https://sandbox.example.test/api/health"),
      env,
      { waitUntil() {} } as ExecutionContext,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: "ok", database: "connected" })
    db.close()
  })

  it("accepts authenticated duplicate events once without storing customer or card data", async () => {
    const { db, call } = setup()
    const body = JSON.stringify({
      id: "evt_123&1",
      event: "PAYMENT_CONFIRMED",
      payment: { id: "pay_123", subscription: "sub_123", customer: "private-customer", creditCard: { creditCardToken: "private-card" } },
    })
    expect((await call(body)).status).toBe(200)
    expect((await call(body)).status).toBe(200)
    const rows = db.prepare("SELECT * FROM asaas_events").all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: "evt_123&1", event: "PAYMENT_CONFIRMED", payment_id: "pay_123", subscription_id: "sub_123", status: "pending" })
    expect(JSON.stringify(rows)).not.toContain("private")
    db.close()
  })

  it("rejects unauthorized and malformed requests, and accepts configured production events", async () => {
    const { db, call, env } = setup()
    expect((await call("{}", "wrong-token")).status).toBe(401)
    expect((await call("not-json")).status).toBe(400)
    expect((await call(JSON.stringify({ id: "evt_1", event: "bad event" }))).status).toBe(400)
    expect((await call(JSON.stringify({ id: "evt_1", event: "PAYMENT_RECEIVED" }), undefined, {
      ...env, ASAAS_ENVIRONMENT: "production", ASAAS_API_KEY: undefined,
    })).status).toBe(503)
    expect((await call(JSON.stringify({ id: "evt_2", event: "PAYMENT_RECEIVED" }), undefined, {
      ...env, ASAAS_ENVIRONMENT: "production", ASAAS_API_KEY: "production-test-key",
    })).status).toBe(200)
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_events").get()).toEqual({ count: 1 })
    db.close()
  })

  it("returns an error when persistence fails so Asaas can retry", async () => {
    const { db, call } = setup()
    db.close()
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await call(JSON.stringify({ id: "evt_1", event: "PAYMENT_RECEIVED" }))).status).toBe(500)
    error.mockRestore()
  })
})
