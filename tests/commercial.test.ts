import { DatabaseSync } from "node:sqlite"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import worker, { sha256, type Env } from "../worker/index"

async function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Loja','loja'),('other','Outra','outra');
    INSERT INTO users(id,email,name,password_hash,password_salt) VALUES
      ('admin','admin@example.test','Admin','hash','salt'),
      ('seller','seller@example.test','Vendedor','hash','salt'),
      ('outsider','out@example.test','Outra loja','hash','salt');
    INSERT INTO organization_members(organization_id,user_id,role) VALUES
      ('org','admin','admin'),('org','seller','agent'),('other','outsider','admin');
    INSERT INTO subscriptions(id,organization_id,status,period_ends_at) VALUES('sub','org','active','2099-01-01');
    INSERT INTO contacts(id,organization_id,phone_e164,name) VALUES
      ('c1','org','+5511999999991','A'),('c2','org','+5511999999992','B'),
      ('c3','other','+5511999999993','C');
    INSERT INTO leads(id,organization_id,contact_id,status,source,source_method) VALUES
      ('l1','org','c1','new','meta_ads','automatic'),
      ('l2','org','c2','new','unknown','unknown'),
      ('l3','other','c3','sold','meta_ads','manual');
    INSERT INTO sales(id,organization_id,lead_id,amount_cents,sold_at,confirmed_by,source,seller_id,model)
      VALUES('other-sale','other','l3',999999,'2026-12-01T12:00:00Z','outsider','meta_ads','outsider','T10');
  `)
  db.prepare("INSERT INTO sessions(id,token_hash,user_id,organization_id,expires_at) VALUES('session',?,'admin','org','2099-01-01')")
    .run(await sha256("token"))
  const env = {
    APP_ORIGIN: "https://example.test",
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          sql, args,
          bind(...values: unknown[]) { args = values; this.args = values; return this },
          async first() { return db.prepare(sql).get(...args as never[]) },
          async all() { return { results: db.prepare(sql).all(...args as never[]) } },
          async run() { return { meta: { changes: Number(db.prepare(sql).run(...args as never[]).changes) } } },
        }
      },
      async batch(statements: Array<{ sql: string; args: unknown[] }>) {
        return statements.map((statement) => ({ meta: { changes: Number(db.prepare(statement.sql).run(...statement.args as never[]).changes) } }))
      },
    },
  } as unknown as Env
  const call = (path: string, method = "GET", body?: unknown) => worker.fetch(
    new Request(`https://example.test${path}`, {
      method, headers: { cookie: "__Host-av_flow_crm_session=token", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { waitUntil() {} } as unknown as ExecutionContext,
  )
  return { db, call }
}

describe("atribuição comercial", () => {
  it("registra indicação fora do tráfego pago e calcula totais, filtros, gasto e meta por empresa", async () => {
    const { db, call } = await setup()
    expect((await call("/api/leads/l1/sale", "POST", { amount: 108000, units: 2, soldAt: "2026-12-02T12:00:00Z", source: "meta_ads", sellerId: "seller", model: "T10" })).status).toBe(201)
    expect((await call("/api/leads/l2/sale", "POST", { amount: 72000, soldAt: "2026-12-03T12:00:00Z", source: "referral", sellerId: "admin", model: "PIX" })).status).toBe(201)
    expect((await call("/api/commercial/spend", "PUT", { date: "2026-12-03", platform: "meta_ads", amount: 3000 })).status).toBe(200)
    expect((await call("/api/commercial/goal", "PUT", { month: "2026-12", amount: 200000 })).status).toBe(200)
    expect((await call("/api/commercial/goal", "PUT", { month: "2026-12", metric: "units", amount: 20 })).status).toBe(200)
    const result = await (await call("/api/commercial?from=2026-12-01&to=2026-12-31")).json() as {
      totals: { count: number; totalCents: number; paidCount: number; paidCents: number }; sales: Array<{ units: number }>; spend: number; goal: number; goalUnits: number; goalRevenue: number; goalUnitsSold: number
    }
    expect(result.totals).toEqual({ count: 2, totalCents: 18000000, paidCount: 1, paidCents: 10800000 })
    expect(result.spend).toBe(300000)
    expect(result.totals.paidCents / result.spend).toBe(36)
    expect(result.goal).toBe(20000000)
    expect(result.goalUnits).toBe(20)
    expect(result.goalRevenue).toBe(18000000)
    expect(result.goalUnitsSold).toBe(3)
    expect(result.sales.map(({ units }) => units).sort()).toEqual([1, 2])
    const filtered = await (await call("/api/commercial?from=2026-12-01&to=2026-12-31&source=referral&seller=admin&model=PIX")).json() as typeof result
    expect(filtered.totals).toEqual({ count: 1, totalCents: 7200000, paidCount: 0, paidCents: 0 })
    expect(filtered.goalRevenue).toBe(18000000)
    expect((await call("/api/commercial/goal", "PUT", { month: "2027-01", metric: "units", amount: 20 })).status).toBe(200)
    const unitsOnly = await (await call("/api/commercial?from=2027-01-01&to=2027-01-31")).json() as typeof result
    expect(unitsOnly.goal).toBeNull()
    expect(unitsOnly.goalUnits).toBe(20)
    expect(unitsOnly.goalUnitsSold).toBe(0)
    expect(db.prepare("SELECT source,source_method FROM leads WHERE id='l2'").get()).toMatchObject({ source: "referral", source_method: "manual" })
    expect(db.prepare("SELECT source_method FROM leads WHERE id='l1'").get()).toMatchObject({ source_method: "automatic" })
    db.close()
  })

  it("rejeita vendedor de outra empresa e não trata gasto ausente como zero", async () => {
    const { db, call } = await setup()
    expect((await call("/api/leads/l1/sale", "POST", { amount: 5, sellerId: "outsider" })).status).toBe(400)
    expect(db.prepare("SELECT COUNT(*) count FROM sales WHERE organization_id='org'").get()).toMatchObject({ count: 0 })
    const result = await (await call("/api/commercial?from=2026-12-01&to=2026-12-31")).json() as { spend: number | null }
    expect(result.spend).toBeNull()
    expect((await call("/api/commercial/spend", "PUT", { date: "2026-02-30", platform: "meta_ads", amount: 5 })).status).toBe(400)
    expect((await call("/api/commercial/spend", "PUT", { date: "2026-12-10", platform: "meta_ads", amount: 5, days: 3 })).status).toBe(400)
    expect((await call("/api/commercial/goal", "PUT", { month: "2026-12", metric: "units", amount: 2.5 })).status).toBe(400)
    expect((await call("/api/commercial/spend", "PUT", { date: "2026-12-07", platform: "meta_ads", amount: 100, days: 7 })).status).toBe(200)
    expect(db.prepare("SELECT COUNT(*) count,SUM(amount_cents) total,MIN(spend_date) first FROM commercial_ad_spend WHERE organization_id='org'").get())
      .toMatchObject({ count: 7, total: 10000, first: "2026-12-01" })
    db.close()
  })

  it("registra nova venda recorrente sem modificar a origem inicial e sem duplicar uma tentativa repetida", async () => {
    const { db, call } = await setup()
    const first = { amount: 100, units: 2, source: "meta_ads", sellerId: "seller", model: "T10", requestKey: "first" }
    expect((await call("/api/leads/l1/sale", "POST", first)).status).toBe(201)
    expect((await call("/api/leads/l1/sale", "POST", first)).status).toBe(200)
    const repeat = { amount: 50, source: "returning_customer", sellerId: "admin", model: "PIX", repeatSale: true, requestKey: "repeat" }
    expect((await call("/api/leads/l1/sale", "POST", repeat)).status).toBe(201)
    expect((await call("/api/leads/l1/sale", "POST", repeat)).status).toBe(200)
    expect((await call("/api/leads/l1/sale", "POST", { ...repeat, amount: 51 })).status).toBe(409)
    expect((await call("/api/leads/l1/sale", "POST", { ...repeat, units: 2 })).status).toBe(409)
    expect(db.prepare("SELECT source,source_method FROM leads WHERE id='l1'").get()).toMatchObject({ source: "meta_ads", source_method: "automatic" })
    expect(db.prepare("SELECT COUNT(*) count FROM sales WHERE lead_id='l1'").get()).toMatchObject({ count: 2 })
    expect(db.prepare("SELECT SUM(units) units FROM sales WHERE lead_id='l1'").get()).toMatchObject({ units: 3 })
    expect(db.prepare("SELECT COUNT(*) count FROM lead_status_history WHERE lead_id='l1'").get()).toMatchObject({ count: 1 })
    db.close()
  })
})
