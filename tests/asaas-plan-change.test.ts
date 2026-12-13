import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { changeAsaasPlan } from "../worker/asaas-plan-change"
import type { Env } from "../worker/index"

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Empresa','empresa');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
      VALUES('legacy-sub','org','expired','pro',datetime('now','-1 day'));
    INSERT INTO asaas_checkout_attempts(id,organization_id,plan,cycle,amount_cents,first_due_date,status,checkout_id)
      VALUES('attempt','org','pro','monthly',21900,date('now'),'completed','checkout');
    INSERT INTO asaas_billing_subscriptions
      (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
      VALUES('org','asaas-sub','checkout','pro','monthly',21900);
  `)
  const dbApi = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            sql,
            args,
            async first() { return db.prepare(sql).get(...args as never[]) ?? null },
            async run() {
              const result = db.prepare(sql).run(...args as never[])
              return { meta: { changes: Number(result.changes) } }
            },
          }
        },
      }
    },
    async batch(statements: Array<{ sql: string; args: unknown[] }>) {
      db.exec("BEGIN")
      try {
        const results = statements.map(({ sql, args }) => db.prepare(sql).run(...args as never[]))
        db.exec("COMMIT")
        return results.map((result) => ({ meta: { changes: Number(result.changes) } }))
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    },
  }
  const env = {
    DB: dbApi,
    ASAAS_ENVIRONMENT: "sandbox",
    ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
    ASAAS_API_KEY: "test-key",
  } as unknown as Env
  return { db, env }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("troca de plano Asaas", () => {
  it("aplica permissões imediatamente e preço apenas nas próximas cobranças", async () => {
    const { db, env } = setup()
    const calls: Array<{ url: string; options: RequestInit }> = []
    vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
      calls.push({ url, options })
      if (options.method === "GET")
        return Response.json({
          id: "asaas-sub", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219, status: "ACTIVE",
        })
      return Response.json({
        id: "asaas-sub", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 359, status: "ACTIVE",
      })
    }))
    expect(await changeAsaasPlan(env, "org", "scale"))
      .toEqual({ plan: "scale", cycle: "monthly", amountCents: 35900 })
    expect(calls).toHaveLength(2)
    expect(JSON.parse(String(calls[1]!.options.body))).toEqual({
      value: 359,
      description: "AV Flow Scale",
      updatePendingPayments: false,
    })
    expect(db.prepare("SELECT plan,current_amount_cents FROM asaas_billing_subscriptions").get())
      .toEqual({ plan: "scale", current_amount_cents: 35900 })
    expect(db.prepare("SELECT from_amount_cents,to_amount_cents,status FROM asaas_plan_changes").get())
      .toEqual({ from_amount_cents: 21900, to_amount_cents: 35900, status: "completed" })
    db.close()
  })

  it("recovers a lost update response by checking provider state without issuing another change", async () => {
    const { db, env } = setup()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        id: "asaas-sub", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 219, status: "ACTIVE",
      }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(Response.json({
        id: "asaas-sub", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 359, status: "ACTIVE",
      }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(changeAsaasPlan(env, "org", "scale")).rejects.toThrow("verificado")
    expect(db.prepare("SELECT status FROM asaas_plan_changes").get()).toEqual({ status: "uncertain" })
    expect(await changeAsaasPlan(env, "org", "scale"))
      .toEqual({ plan: "scale", cycle: "monthly", amountCents: 35900 })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(db.prepare("SELECT status FROM asaas_plan_changes").get()).toEqual({ status: "completed" })
    db.close()
  })

  it("refuses provider drift, duplicate pending changes, and production calls", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO asaas_plan_changes
        (id,organization_id,from_plan,from_amount_cents,to_plan,to_amount_cents,cycle,status)
        VALUES('pending','org','pro',21900,'essencial',11900,'monthly','uncertain');
    `)
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    await expect(changeAsaasPlan(env, "org", "scale")).rejects.toThrow("pendente")
    expect(fetchMock).not.toHaveBeenCalled()
    db.exec("UPDATE asaas_plan_changes SET status='failed'")
    fetchMock.mockResolvedValue(Response.json({
      id: "asaas-sub", billingType: "CREDIT_CARD", cycle: "MONTHLY", value: 119, status: "ACTIVE",
    }))
    await expect(changeAsaasPlan(env, "org", "scale")).rejects.toThrow("conciliação manual")
    expect(db.prepare("SELECT status FROM asaas_plan_changes WHERE to_plan='scale'").get())
      .toEqual({ status: "uncertain" })
    await expect(changeAsaasPlan({
      ...env,
      ASAAS_ENVIRONMENT: "production",
      ASAAS_ACCOUNT_CHECKOUT_ENABLED: "false",
    }, "org", "scale"))
      .rejects.toThrow("disponível")
    db.close()
  })
})
