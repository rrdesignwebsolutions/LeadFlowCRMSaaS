import { useEffect, useState } from "react";
import { ArrowUpRight, Check, CreditCard, ShieldCheck, Sparkles } from "lucide-react";
import { api, errorMessage, money } from "./api";

export type PlanId = "essencial" | "pro" | "scale";
type BillingPlans = { available: PlanId[]; dynamic: boolean; provider?: "asaas-sandbox" };

export const plans: Array<{
  id: PlanId;
  name: string;
  price: number;
  description: string;
  features: string[];
  seats: number;
  featured?: boolean;
}> = [
  {
    id: "essencial",
    name: "Essencial",
    price: 11900,
    description: "Para organizar suas vendas e acompanhar oportunidades.",
    features: ["Funil de vendas e gestão de leads", "Relatórios comerciais", "Até 3 usuários"],
    seats: 3,
  },
  {
    id: "pro",
    name: "Pro",
    price: 21900,
    description: "CRM completo com atendimento humano pelo WhatsApp.",
    features: ["Tudo do Essencial", "WhatsApp com atendimento humano", "Catálogo de produtos", "Até 3 usuários"],
    seats: 3,
  },
  {
    id: "scale",
    name: "Scale",
    price: 35900,
    description: "A experiência completa para sua equipe vender com mais organização.",
    features: ["Tudo do Pro", "Chat do site e e-mail", "Assistente de IA e fluxos de atendimento", "Até 5 usuários"],
    seats: 5,
    featured: true,
  },
];

export default function Plans({ meRole }: { meRole: string }) {
  const [available, setAvailable] = useState<PlanId[]>([]);
  const [dynamic, setDynamic] = useState(false);
  const [asaasSandbox, setAsaasSandbox] = useState(false);
  const [error, setError] = useState("");
  const [loadingPlan, setLoadingPlan] = useState<PlanId | null>(null);
  const [annual, setAnnual] = useState(false);
  const isAdmin = meRole === "admin";

  useEffect(() => {
    api<BillingPlans>("/api/billing/plans")
      .then((result) => { setAvailable(result.available); setDynamic(result.dynamic); setAsaasSandbox(result.provider === "asaas-sandbox"); })
      .catch((e) => setError(errorMessage(e)));
  }, []);

  async function subscribe(planId: PlanId) {
    setError("");
    setLoadingPlan(planId);
    try {
      const { checkoutUrl } = await api<{ checkoutUrl: string }>("/api/billing/checkout", {
        method: "POST",
        body: { planId, cycle: annual ? "annual" : "monthly" },
      });
      window.location.assign(checkoutUrl);
    } catch (e) {
      setError(errorMessage(e));
      setLoadingPlan(null);
    }
  }

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow green">PLANOS AV FLOW</p>
          <h1>Escolha seu plano</h1>
          <p>{asaasSandbox ? "Ambiente de testes Asaas: nenhuma contratação será ativada." : "Escolha o período de acesso. O pagamento é processado pela InfinitePay."}</p>
        </div>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {!isAdmin && <p className="callout" role="status">Somente o administrador da empresa pode contratar ou alterar o plano.</p>}
      <div style={{ display: "flex", gap: 8, margin: "12px 0" }} role="group" aria-label="Periodicidade">
        <button className={annual ? "button secondary" : "button"} onClick={() => setAnnual(false)}>Mensal</button>
        <button className={annual ? "button" : "button secondary"} disabled={!dynamic} onClick={() => setAnnual(true)}>Anual · 2 meses grátis</button>
      </div>
      <div className="pricing-grid">
        {plans.map((plan) => (
          <article className={plan.featured ? "pricing-card featured" : "pricing-card"} key={plan.id}>
            {plan.featured && <span className="pricing-badge"><Sparkles size={13} /> MELHOR ESCOLHA</span>}
            <h2>{plan.name}</h2>
            <p className="pricing-description">{plan.description}</p>
            <p className="pricing-price">{annual ? money(plan.price * 10) : money(plan.price)}<span>{annual ? "/ano" : "/mês"}</span></p>
            {annual && <p className="pricing-description">Equivale a {money(Math.round((plan.price * 10) / 12))}/mês · economia de {money(plan.price * 2)}</p>}
            <p className={plan.featured ? "pricing-per-user highlighted" : "pricing-per-user"}>
              {money(Math.round(plan.price / plan.seats))} por pessoa/mês · até {plan.seats} usuários
            </p>
            <ul>
              {plan.features.map((feature) => <li key={feature}><Check size={16} />{feature}</li>)}
            </ul>
            <button
              className={plan.featured ? "button pricing-action" : "button secondary pricing-action"}
              disabled={!isAdmin || !available.includes(plan.id) || loadingPlan !== null}
              onClick={() => void subscribe(plan.id)}
            >
              <CreditCard size={16} />
              {loadingPlan === plan.id ? "Abrindo pagamento..." : available.includes(plan.id) ? (asaasSandbox ? "Testar com Asaas" : "Assinar com InfinitePay") : "Link em configuração"}
              {available.includes(plan.id) && <ArrowUpRight size={15} />}
            </button>
          </article>
        ))}
      </div>
      <section className="panel benchmark-panel">
        <div className="panel-title">
          <div>
            <p className="eyebrow green">COMPARATIVO DE MERCADO</p>
            <h2>Compare os custos para sua equipe</h2>
            <p>Referência de custo mensal para uma equipe de 3 pessoas.</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="leads-table benchmark-table">
            <thead><tr><th>CRM</th><th>Referência por pessoa/mês</th><th>Total para 3 pessoas/mês</th></tr></thead>
            <tbody>
              <tr><td>Pipedrive</td><td>~R$ 81</td><td>~R$ 243</td></tr>
              <tr><td>Kommo</td><td>~R$ 86–193</td><td>~R$ 258–579</td></tr>
              <tr className="benchmark-highlight"><td><b>AV Flow Scale</b><span className="benchmark-tag">Até 5 usuários incluídos</span></td><td><b>R$ 119,67</b></td><td><b>R$ 359</b><span className="benchmark-tag">Preço mensal para a equipe</span></td></tr>
            </tbody>
          </table>
        </div>
        <p className="benchmark-footnote">
          Valores de mercado aproximados, consultados em 2026. Planos, recursos, periodicidade e condições comerciais não são necessariamente equivalentes; preços podem variar.
          {" "}<a className="underline" href="https://www.calculadorakommo.com.br/blog/quanto-custa-crm-brasil-precos" target="_blank" rel="noreferrer">Ver referência</a>.
        </p>
      </section>
      <section className="billing-note">
        <span className="billing-icon"><ShieldCheck size={20} /></span>
        <div>
          <h3>{asaasSandbox ? "Checkout Asaas em testes" : "Pagamento seguro pela InfinitePay"}</h3>
          <p>{asaasSandbox ? "Não use dados reais: a confirmação de pagamento e ativação automática ainda não estão disponíveis." : dynamic ? "O pagamento é avulso e a renovação não é automática." : "A recorrência é cobrada pela InfinitePay; a ativação e renovação no AV Flow precisam de confirmação manual."}</p>
        </div>
      </section>
    </>
  );
}
