import type { Env, Session } from "./index"
import { saleOrigins } from "../src/saleOrigins"

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

export function validOrigin(value: unknown): value is string {
  return typeof value === "string" && saleOrigins.some(([origin]) => origin === value)
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function cents(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e9
    ? Math.round(value * 100) : null
}

export async function commercialRoutes(request: Request, env: Env, auth: Session, url: URL) {
  if (url.pathname === "/api/commercial" && request.method === "GET") {
    const from = url.searchParams.get("from") ?? ""
    const to = url.searchParams.get("to") ?? ""
    const source = url.searchParams.get("source") ?? ""
    const seller = url.searchParams.get("seller") ?? ""
    const model = url.searchParams.get("model") ?? ""
    if (!validDate(from) || !validDate(to) || from > to || (source && !validOrigin(source)) || seller.length > 200 || model.length > 160)
      return json({ error: "Filtros comerciais inválidos." }, 400)
    const filters = ["s.organization_id=?", "date(s.sold_at)>=?", "date(s.sold_at)<=?"]
    const values: string[] = [auth.organizationId, from, to]
    if (source) { filters.push("s.source=?"); values.push(source) }
    if (seller === "unassigned") filters.push("s.seller_id IS NULL")
    else if (seller) { filters.push("s.seller_id=?"); values.push(seller) }
    if (model) { filters.push("s.model=?"); values.push(model) }
    const where = filters.join(" AND ")
    const [totals, sales, sellers, sellerPerformance, models, spend, spendRows, goal, goalSales] = await Promise.all([
      env.DB.prepare(`SELECT COUNT(*) count,COALESCE(SUM(s.amount_cents),0) totalCents,
        COALESCE(SUM(CASE WHEN s.source IN ('meta_ads','google_ads') THEN s.amount_cents ELSE 0 END),0) paidCents,
        COALESCE(SUM(s.source IN ('meta_ads','google_ads')),0) paidCount FROM sales s WHERE ${where}`)
        .bind(...values).first<{ count: number; totalCents: number; paidCents: number; paidCount: number }>(),
      env.DB.prepare(`SELECT s.id,s.amount_cents amountCents,s.units,s.sold_at soldAt,s.source,s.model,
        u.name seller,c.name contactName,c.phone_e164 phone FROM sales s
        JOIN leads l ON l.id=s.lead_id AND l.organization_id=s.organization_id
        JOIN contacts c ON c.id=l.contact_id AND c.organization_id=l.organization_id
        LEFT JOIN users u ON u.id=s.seller_id
        WHERE ${where} ORDER BY s.sold_at DESC,s.id LIMIT 500`).bind(...values).all(),
      env.DB.prepare(`SELECT DISTINCT u.id,u.name FROM sales s JOIN users u ON u.id=s.seller_id
        WHERE s.organization_id=? ORDER BY u.name`).bind(auth.organizationId).all(),
      env.DB.prepare(`SELECT s.seller_id id,u.name,COUNT(*) count,
        COALESCE(SUM(s.amount_cents),0) totalCents FROM sales s
        LEFT JOIN users u ON u.id=s.seller_id
        WHERE ${where} GROUP BY s.seller_id,u.name ORDER BY totalCents DESC,u.name`)
        .bind(...values).all(),
      env.DB.prepare("SELECT DISTINCT model FROM sales WHERE organization_id=? AND model IS NOT NULL AND model<>'' ORDER BY model")
        .bind(auth.organizationId).all(),
      env.DB.prepare(`SELECT COUNT(*) count,SUM(amount_cents) totalCents FROM commercial_ad_spend
        WHERE organization_id=? AND spend_date>=? AND spend_date<=? AND (?='' OR platform=?)`)
        .bind(auth.organizationId, from, to, source === "meta_ads" || source === "google_ads" ? source : "", source).first<{ count: number; totalCents: number | null }>(),
      env.DB.prepare(`SELECT spend_date date,platform,amount_cents amountCents FROM commercial_ad_spend
        WHERE organization_id=? AND spend_date>=? AND spend_date<=? ORDER BY spend_date DESC,platform LIMIT 200`)
        .bind(auth.organizationId, from, to).all(),
      env.DB.prepare(`SELECT amount_cents amountCents,units,revenue_enabled revenueEnabled
        FROM commercial_monthly_goals WHERE organization_id=? AND month=?`)
        .bind(auth.organizationId, from.slice(0, 7)).first<{ amountCents: number; units: number | null; revenueEnabled: number }>(),
      env.DB.prepare(`SELECT COALESCE(SUM(amount_cents),0) totalCents,COALESCE(SUM(units),0) unitsSold
        FROM sales WHERE organization_id=? AND substr(sold_at,1,7)=?`)
        .bind(auth.organizationId, from.slice(0, 7)).first<{ totalCents: number; unitsSold: number }>(),
    ])
    return json({ totals, sales: sales.results, sellers: sellers.results, sellerPerformance: sellerPerformance.results, models: models.results,
      spend: spend?.count ? spend.totalCents : null, spendEntries: spend?.count ?? 0,
      spendRows: spendRows.results, goal: goal?.revenueEnabled ? goal.amountCents : null, goalUnits: goal?.units ?? null,
      goalRevenue: goalSales?.totalCents ?? 0, goalUnitsSold: goalSales?.unitsSold ?? 0 })
  }

  if ((url.pathname === "/api/commercial/spend" || url.pathname === "/api/commercial/goal") && request.method === "PUT") {
    if (auth.role !== "admin" && auth.role !== "manager")
      return json({ error: "Apenas administradores e gerentes podem alterar investimento ou meta." }, 403)
    const body = await request.json<Record<string, unknown>>()
    if (url.pathname.endsWith("/spend")) {
      const amount = cents(body.amount)
      if (amount === null) return json({ error: "Informe um valor válido." }, 400)
      if (typeof body.date !== "string" || !validDate(body.date) || (body.platform !== "meta_ads" && body.platform !== "google_ads"))
        return json({ error: "Informe data e plataforma válidas." }, 400)
      const days = body.days === undefined ? 1 : body.days
      if (days !== 1 && days !== 7 && days !== 15 && days !== 30)
        return json({ error: "Informe um período válido." }, 400)
      // O total do período é dividido entre os dias que terminam na data informada.
      const base = Math.floor(amount / days)
      const remainder = amount - base * days
      const end = new Date(`${body.date}T00:00:00Z`)
      const statements = Array.from({ length: days }, (_, index) => {
        const day = new Date(end)
        day.setUTCDate(end.getUTCDate() - (days - 1 - index))
        return env.DB.prepare(`INSERT INTO commercial_ad_spend(organization_id,spend_date,platform,amount_cents,updated_by)
          VALUES(?,?,?,?,?) ON CONFLICT(organization_id,spend_date,platform) DO UPDATE SET
          amount_cents=excluded.amount_cents,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
          .bind(auth.organizationId, day.toISOString().slice(0, 10), body.platform, base + (index < remainder ? 1 : 0), auth.userId)
      })
      await env.DB.batch(statements)
    } else {
      if (typeof body.month !== "string" || !/^\d{4}-\d{2}$/.test(body.month) || !validDate(`${body.month}-01`))
        return json({ error: "Informe um mês válido." }, 400)
      const metric = body.metric ?? "revenue"
      if (metric === "units") {
        if (typeof body.amount !== "number" || !Number.isInteger(body.amount) || body.amount < 1 || body.amount > 1e6)
          return json({ error: "Informe uma meta de unidades válida." }, 400)
        await env.DB.prepare(`INSERT INTO commercial_monthly_goals(organization_id,month,amount_cents,units,revenue_enabled,updated_by)
          VALUES(?,?,0,?,0,?) ON CONFLICT(organization_id,month) DO UPDATE SET
          units=excluded.units,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
          .bind(auth.organizationId, body.month, body.amount, auth.userId).run()
      } else if (metric === "revenue") {
        const amount = cents(body.amount)
        if (amount === null) return json({ error: "Informe um valor válido." }, 400)
        await env.DB.prepare(`INSERT INTO commercial_monthly_goals(organization_id,month,amount_cents,units,revenue_enabled,updated_by)
          VALUES(?,?,?,NULL,1,?) ON CONFLICT(organization_id,month) DO UPDATE SET
          amount_cents=excluded.amount_cents,revenue_enabled=1,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
          .bind(auth.organizationId, body.month, amount, auth.userId).run()
      } else {
        return json({ error: "Tipo de meta inválido." }, 400)
      }
    }
    return json({ ok: true })
  }
  return null
}
