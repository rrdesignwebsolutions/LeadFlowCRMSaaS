import { useEffect, useState, type FormEvent } from "react"
import { api, errorMessage, money } from "./api"
import { originLabel, saleOrigins } from "./saleOrigins"

type Filters = { from: string; to: string; source: string; seller: string; model: string }
type Data = {
  totals: { count: number; totalCents: number; paidCount: number; paidCents: number }
  sales: Array<{ id: string; amountCents: number | null; units: number; soldAt: string; source: string; model: string | null; seller: string | null; contactName: string | null; phone: string }>
  sellers: Array<{ id: string; name: string }>
  sellerPerformance: Array<{ id: string | null; name: string | null; count: number; totalCents: number }>
  models: Array<{ model: string }>
  spend: number | null
  spendEntries: number
  spendRows: Array<{ date: string; platform: string; amountCents: number }>
  goal: number | null
  goalUnits: number | null
  goalRevenue: number
  goalUnitsSold: number
}

const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
const parseAmount = (value: FormDataEntryValue | null) => Number(String(value ?? "").replace(/\./g, "").replace(",", "."))
type GoalMetric = "revenue" | "units"

export default function CommercialDashboard({ canEdit }: { canEdit: boolean }) {
  const [filters, setFilters] = useState<Filters>(() => {
    const now = today()
    return { from: `${now.slice(0, 7)}-01`, to: now, source: "", seller: "", model: "" }
  })
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [goalMetric, setGoalMetric] = useState<GoalMetric>("revenue")

  useEffect(() => {
    let active = true
    setData(null)
    setError("")
    api<Data>(`/api/commercial?${new URLSearchParams(filters)}`).then((result) => {
      if (active) setData(result)
    }).catch((e) => { if (active) setError(errorMessage(e)) })
    return () => { active = false }
  }, [filters, revision])

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setFilters({ from: String(form.get("from")), to: String(form.get("to")), source: String(form.get("source")), seller: String(form.get("seller")), model: String(form.get("model")) })
  }

  async function save(event: FormEvent<HTMLFormElement>, kind: "spend" | "goal") {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const rawAmount = String(form.get("amount") ?? "").trim()
    const metric = kind === "goal" ? String(form.get("metric") ?? "revenue") : "revenue"
    const amount = kind === "goal" && metric === "units" ? Number(rawAmount) : parseAmount(rawAmount)
    const validAmount = Number.isFinite(amount) && amount >= 0 &&
      (kind !== "goal" || metric !== "units" || (Number.isSafeInteger(amount) && amount >= 1 && amount <= 1e6))
    if (!rawAmount || !validAmount) {
      setError(kind === "goal" && metric === "units" ? "Informe uma quantidade inteira de unidades válida." : "Informe um valor válido.")
      return
    }
    setSaving(true)
    setError("")
    setNotice("")
    try {
      await api(`/api/commercial/${kind}`, { method: "PUT", body: kind === "spend"
        ? { date: form.get("date"), platform: form.get("platform"), amount, days: Number(form.get("days")) }
        : { month: form.get("month"), metric, amount } })
      setNotice(kind === "spend" ? "Investimento salvo." : metric === "units" ? "Meta de unidades salva." : "Meta de faturamento salva.")
      setRevision((value) => value + 1)
    } catch (e) { setError(errorMessage(e)) } finally { setSaving(false) }
  }

  const totals = data?.totals
  const paidSource = !filters.source || filters.source === "meta_ads" || filters.source === "google_ads"
  const comparable = paidSource && !filters.seller && !filters.model
  const spend = comparable ? data?.spend : null
  const roas = spend && totals ? totals.paidCents / spend : null
  const acquisition = spend != null && totals?.paidCount ? spend / totals.paidCount : null
  const revenueGoalProgress = data?.goal ? Math.round(data.goalRevenue / data.goal * 100) : 0
  const unitsGoalProgress = data?.goalUnits ? Math.round(data.goalUnitsSold / data.goalUnits * 100) : 0

  return <section className="panel commercial-dashboard" aria-label="Desempenho comercial">
    <div className="panel-title"><div><h2>Desempenho comercial</h2><p>Vendas confirmadas no período selecionado.</p></div></div>
    <form key={data ? "loaded" : "loading"} className="form commercial-filters" onSubmit={apply} aria-label="Filtros de vendas">
      <label>De<input type="date" name="from" required defaultValue={filters.from} /></label>
      <label>Até<input type="date" name="to" required defaultValue={filters.to} /></label>
      <label>Origem<select name="source" defaultValue={filters.source}><option value="">Todas</option>{saleOrigins.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <label>Vendedor<select name="seller" defaultValue={filters.seller}><option value="">Todos</option><option value="unassigned">Não informado</option>{data?.sellers.map((seller) => <option key={seller.id} value={seller.id}>{seller.name}</option>)}</select></label>
      <label>Modelo<select name="model" defaultValue={filters.model}><option value="">Todos</option>{data?.models.map(({ model }) => <option key={model} value={model}>{model}</option>)}</select></label>
      <button className="button" type="submit">Filtrar</button>
    </form>
    {error && <p className="auth-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!data && !error && <p className="muted">Carregando indicadores...</p>}
    {data && totals && <>
      <div className="metrics commercial-metrics">
        <article className="metric"><span>Faturamento geral</span><strong>{money(totals.totalCents)}</strong><small>{totals.count} vendas</small></article>
        <article className="metric"><span>Tráfego pago</span><strong>{money(totals.paidCents)}</strong><small>{totals.paidCount} vendas · {totals.totalCents ? `${Math.round(totals.paidCents / totals.totalCents * 100)}% da receita` : "sem receita"}</small></article>
        <article className="metric"><span>Outras origens</span><strong>{money(totals.totalCents - totals.paidCents)}</strong><small>{totals.count - totals.paidCount} vendas, incluindo desconhecidas</small></article>
        <article className="metric"><span>Ticket médio geral</span><strong>{totals.count ? money(totals.totalCents / totals.count) : "—"}</strong><small>Faturamento ÷ vendas</small></article>
        <article className="metric"><span>Investimento em anúncios</span><strong>{spend != null ? money(spend) : "—"}</strong><small>{comparable ? "Lançamentos manuais no período" : "Indisponível para este filtro"}</small></article>
        <article className="metric"><span>ROAS do tráfego pago</span><strong>{roas != null ? `${roas.toFixed(2)}x` : "—"}</strong><small>Receita paga ÷ investimento</small></article>
        <article className="metric"><span>Custo por venda paga</span><strong>{acquisition != null ? money(acquisition) : "—"}</strong><small>Investimento ÷ vendas pagas</small></article>
      </div>
      <section className="commercial-goal" aria-label="Meta mensal da loja">
        <div className="commercial-goal-copy">
          <span>Meta da loja · {filters.from.slice(0, 7)}</span>
          {data.goal == null && data.goalUnits == null && <strong>Meta não definida</strong>}
        </div>
        {(data.goal != null || data.goalUnits != null) && <div className="commercial-goal-items">
          {data.goal != null && <div className="commercial-goal-item">
            <div className="commercial-goal-item-copy"><strong>Faturamento</strong><span>{money(data.goalRevenue)} de {money(data.goal)} · {revenueGoalProgress}%</span></div>
            <div className="commercial-goal-track" role="progressbar" aria-valuenow={Math.min(100, revenueGoalProgress)} aria-valuemin={0} aria-valuemax={100} aria-label={`${revenueGoalProgress}% da meta de faturamento`}>
              <span style={{ width: `${Math.min(100, revenueGoalProgress)}%` }} />
            </div>
          </div>}
          {data.goalUnits != null && <div className="commercial-goal-item">
            <div className="commercial-goal-item-copy"><strong>Unidades vendidas</strong><span>{data.goalUnitsSold} de {data.goalUnits} unidades · {unitsGoalProgress}%</span></div>
            <div className="commercial-goal-track" role="progressbar" aria-valuenow={Math.min(100, unitsGoalProgress)} aria-valuemin={0} aria-valuemax={100} aria-label={`${unitsGoalProgress}% da meta de unidades`}>
              <span style={{ width: `${Math.min(100, unitsGoalProgress)}%` }} />
            </div>
          </div>}
        </div>}
      </section>
      {!!data.sellerPerformance.length && <details><summary>Desempenho por vendedor</summary>
        <div className="table-wrap"><table className="leads-table"><thead><tr><th>Vendedor</th><th>Vendas</th><th>Faturamento</th></tr></thead>
          <tbody>{data.sellerPerformance.map((seller) => <tr key={seller.id ?? "unassigned"}><td>{seller.name || "Não informado"}</td><td>{seller.count}</td><td>{money(seller.totalCents)}</td></tr>)}</tbody></table></div>
      </details>}
      {canEdit && <div className="grid commercial-entry-grid">
        <form className="form" onSubmit={(event) => void save(event, "spend")}>
          <h3>Investimento em anúncios</h3>
          <label>Período<select name="days" defaultValue="1"><option value="1">1 dia</option><option value="7">7 dias</option><option value="15">15 dias</option><option value="30">30 dias</option></select></label>
          <label>Data final do período<input name="date" type="date" required defaultValue={today()} /></label>
          <label>Plataforma<select name="platform"><option value="meta_ads">Meta Ads</option><option value="google_ads">Google Ads</option></select></label>
          <label>Valor investido no período (R$)<input name="amount" required inputMode="decimal" placeholder="0,00" /></label>
          <small className="muted">O valor é dividido igualmente entre os dias do período. Salvar substitui os valores já lançados nas mesmas datas e plataforma.</small>
          <button className="button secondary" disabled={saving}>Salvar investimento</button>
        </form>
        <form className="form" onSubmit={(event) => void save(event, "goal")}>
          <h3>Meta mensal da loja</h3>
          <label>Mês<input name="month" type="month" required defaultValue={filters.from.slice(0, 7)} /></label>
          <label>Tipo de meta<select name="metric" value={goalMetric} onChange={(event) => setGoalMetric(event.currentTarget.value === "units" ? "units" : "revenue")}>
            <option value="revenue">Faturamento em reais</option>
            <option value="units">Unidades vendidas</option>
          </select></label>
          <label>{goalMetric === "units" ? "Quantidade de unidades" : "Meta de faturamento (R$)"}
            <input key={goalMetric} name="amount" required type={goalMetric === "units" ? "number" : "text"}
              min={goalMetric === "units" ? 1 : undefined} max={goalMetric === "units" ? 1000000 : undefined}
              step={goalMetric === "units" ? 1 : undefined} inputMode={goalMetric === "units" ? undefined : "decimal"}
              placeholder={goalMetric === "units" ? "20" : "0,00"} />
          </label>
          {goalMetric === "units" && <small className="muted">Acompanhe a quantidade total informada nas vendas registradas no mês.</small>}
          <button className="button secondary" disabled={saving}>Salvar meta</button>
        </form>
      </div>}
      {!!data.spendRows.length && <details><summary>Investimentos lançados no período</summary>
        <ul>{data.spendRows.map((row) => <li key={`${row.date}-${row.platform}`}>{row.date} · {originLabel(row.platform)} · {money(row.amountCents)}</li>)}</ul>
      </details>}
      <details><summary>Vendas no período ({totals.count})</summary>
        {totals.count > 500 && <p className="muted">Exibindo as 500 vendas mais recentes; os totais incluem todas.</p>}
        <div className="table-wrap"><table className="leads-table"><thead><tr><th>Data</th><th>Cliente</th><th>Origem</th><th>Vendedor</th><th>Modelo</th><th>Unidades</th><th>Valor</th></tr></thead>
          <tbody>{data.sales.map((sale) => <tr key={sale.id}><td>{sale.soldAt.slice(0, 10).split("-").reverse().join("/")}</td><td>{sale.contactName || sale.phone}</td><td>{originLabel(sale.source)}</td><td>{sale.seller || "—"}</td><td>{sale.model || "—"}</td><td>{sale.units}</td><td>{sale.amountCents == null ? "—" : money(sale.amountCents)}</td></tr>)}</tbody></table></div>
      </details>
    </>}
  </section>
}
