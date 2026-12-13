import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cancelAsaasSubscription, requestAsaasRefund } from "../worker/asaas-lifecycle"
import type { Env } from "../worker/index"

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Empresa','empresa'),('other','Outra','outra');
    INSERT INTO users(id,email,name,password_hash,password_salt)
      VALUES('admin','admin@example.test','Admin','hash','salt');
    INSERT INTO asaas_billing_subscriptions
      (subscription_id,organization_id,checkout_id,plan,cycle,current_amount_cents)
      VALUES('sub','org','checkout','pro','monthly',21900);
    INSERT INTO asaas_billing_payments
      (payment_id,subscription_id,due_date,amount_cents,paid,paid_through,provider_status,sync_token)
      VALUES('payment','sub','2030-01-01',21900,1,'2030-02-01 03:00:00','CONFIRMED','sync');
    INSERT INTO asaas_checkout_attempts
      (id,organization_id,plan,cycle,amount_cents,first_due_date,status,checkout_id)
      VALUES('attempt','org','pro','monthly',21900,'2030-01-01','completed','checkout');
  `)
  const dbApi = {
    prepare(sql: string) {
      let args: unknown[] = []
      return {
        bind(...values: unknown[]) {
          args = values
          return this
        },
        async first() {
          return db.prepare(sql).get(...args as never[]) ?? null
        },
        async run() {
          const result = db.prepare(sql).run(...args as never[])
          return { meta: { changes: Number(result.changes) } }
        },
      }
    },
    async batch(statements: Array<{ run(): Promise<{ meta: { changes: number } }> }>) {
      db.exec("BEGIN")
      try {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        db.exec("COMMIT")
        return results
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    },
  }
  const env = {
    DB: dbApi,
    ASAAS_ENVIRONMENT: "sandbox",
    ASAAS_API_KEY: "sandbox-test-key",
    ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
  } as unknown as Env
  return { db, env }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("ciclo de vida de assinaturas Asaas", () => {
  it("cancela no provedor e registra cancelamento sem remover o período pago", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "sub", status: "ACTIVE" }))
      .mockResolvedValueOnce(Response.json({ id: "sub", deleted: true }))
    vi.stubGlobal("fetch", fetchMock)

    await expect(cancelAsaasSubscription(env, "org")).resolves.toEqual({
      canceled: true,
      paidThrough: "2030-02-01 03:00:00",
    })
    expect(db.prepare("SELECT status FROM asaas_billing_subscriptions").get()).toEqual({ status: "DELETED" })
    expect(db.prepare("SELECT status FROM asaas_checkout_attempts").get()).toEqual({ status: "canceled" })
    db.close()
  })

  it("confirma estorno pendente e não repete uma tentativa cujo resultado é incerto", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        id: "payment",
        subscription: "sub",
        billingType: "CREDIT_CARD",
        status: "CONFIRMED",
        value: 219,
        originalValue: 219,
        deleted: false,
      }))
      .mockResolvedValueOnce(Response.json({
        id: "payment",
        status: "REFUND_IN_PROGRESS",
        refunds: [{ status: "PENDING", value: 219 }],
      }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(requestAsaasRefund(env, "org", "payment", "admin"))
      .resolves.toEqual({ status: "requested" })
    expect(db.prepare("SELECT status FROM asaas_refund_attempts").get()).toEqual({ status: "requested" })

    db.prepare("DELETE FROM asaas_refund_attempts").run()
    fetchMock.mockReset()
      .mockResolvedValueOnce(Response.json({
        id: "payment",
        subscription: "sub",
        billingType: "CREDIT_CARD",
        status: "CONFIRMED",
        value: 219,
        originalValue: 219,
        deleted: false,
      }))
      .mockRejectedValueOnce(new Error("network timeout"))
    await expect(requestAsaasRefund(env, "org", "payment", "admin")).rejects.toThrow()
    await expect(requestAsaasRefund(env, "org", "payment", "admin"))
      .resolves.toEqual({ status: "uncertain" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(db.prepare("SELECT status FROM asaas_refund_attempts").get()).toEqual({ status: "uncertain" })
    db.close()
  })

  it("não permite estornar cobrança de outra empresa", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    await expect(requestAsaasRefund(env, "other", "payment", "admin")).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.prepare("SELECT COUNT(*) count FROM asaas_refund_attempts").get()).toEqual({ count: 0 })
    db.close()
  })
})
