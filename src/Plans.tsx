import { useEffect, useState } from "react";
import { ArrowUpRight, Check, CreditCard, ShieldCheck, Sparkles } from "lucide-react";
import { api, errorMessage, money } from "./api";

export type PlanId = "essencial" | "pro" | "scale";
type BillingPlans = {
  available: PlanId[]
  dynamic: boolean
  provider?: "asaas" | "asaas-sandbox" | null
  environment?: "sandbox" | "production" | null
  currentPlan?: PlanId | null
  currentCycle?: "monthly" | "annual" | null
  hasAsaasSubscription?: boolean
  subscriptionStatus?: "ACTIVE" | "INACTIVE" | "DELETED" | null
  canceledAt?: string | null
  accessEndsAt?: string | null
  latestPayment?: {
    paymentId: string
    providerStatus: string
    chargebackStatus: string | null
    paid: number
    paidThrough: string
    refundStatus: "creating" | "uncertain" | "requested" | "completed" | "failed" | null
  } | null
}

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
    features: ["Tudo do Essencial", "WhatsApp com atendimento humano", "Classificação de leads por IA, sem respostas automáticas", "Catálogo de produtos", "Até 3 usuários"],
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
  const [provider, setProvider] = useState<BillingPlans["provider"]>(null);
  const [environment, setEnvironment] = useState<BillingPlans["environment"]>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loadingPlan, setLoadingPlan] = useState<PlanId | null>(null);
  const [configuringWebhook, setConfiguringWebhook] = useState(false);
  const [annual, setAnnual] = useState(false);
  const [currentPlan, setCurrentPlan] = useState<PlanId | null>(null);
  const [hasAsaasSubscription, setHasAsaasSubscription] = useState(false);
  const [subscriptionStatus, setSubscriptionStatus] = useState<BillingPlans["subscriptionStatus"]>(null);
  const [accessEndsAt, setAccessEndsAt] = useState<string | null>(null);
  const [latestPayment, setLatestPayment] = useState<BillingPlans["latestPayment"]>(null);
  const [cancelling, setCancelling] = useState(false);
  const [requestingRefund, setRequestingRefund] = useState(false);
  const isAdmin = meRole === "admin";
  const asaasEnabled = provider === "asaas" || provider === "asaas-sandbox";
  const asaasSandbox = provider === "asaas-sandbox";
  const changingAsaasPlan = asaasEnabled && subscriptionStatus === "ACTIVE";

  useEffect(() => {
    api<BillingPlans>("/api/billing/plans")
      .then((result) => {
        setAvailable(result.available);
        setDynamic(result.dynamic);
        setProvider(result.provider ?? null);
        setEnvironment(result.environment ?? null);
        setCurrentPlan(result.currentPlan ?? null);
        setHasAsaasSubscription(result.hasAsaasSubscription ?? false);
        setSubscriptionStatus(result.subscriptionStatus ?? null);
        setAccessEndsAt(result.accessEndsAt ?? null);
        setLatestPayment(result.latestPayment ?? null);
        setAnnual(result.currentCycle === "annual");
      })
      .catch((e) => setError(errorMessage(e)));
  }, []);

  async function subscribe(planId: PlanId) {
    setError("");
    setNotice("");
    setLoadingPlan(planId);
    try {
      if (changingAsaasPlan) {
        await api<{ ok: boolean }>("/api/billing/plan-change", {
          method: "POST",
          body: { planId },
        });
        setCurrentPlan(planId);
        setNotice("Plano alterado. Os recursos do novo plano já estão disponíveis; o novo valor será aplicado às próximas cobranças, sem alterar faturas já emitidas.");
        return;
      }
      const { checkoutUrl } = await api<{ checkoutUrl: string }>("/api/billing/checkout", {
        method: "POST",
        body: { planId, cycle: annual ? "annual" : "monthly" },
      });
      window.location.assign(checkoutUrl);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadingPlan(null);
    }
  }

  async function configureWebhook() {
    setError("");
    setNotice("");
    setConfiguringWebhook(true);
    try {
      await api("/api/billing/asaas/webhook", { method: "POST" });
      setNotice(asaasSandbox
        ? "Webhook do Asaas Sandbox configurado. Eventos de teste serão conciliados automaticamente."
        : "Webhook do Asaas configurado. Eventos de cobrança serão conciliados automaticamente.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setConfiguringWebhook(false);
    }
  }

  async function cancelSubscription() {
    if (!window.confirm(
      "Cancelar a assinatura no Asaas? Isso interrompe as próximas renovações e remove cobranças pendentes. O acesso continua até o fim do período já pago.",
    )) return;
    setError("");
    setNotice("");
    setCancelling(true);
    try {
      const result = await api<{ canceled: boolean; paidThrough: string | null }>(
        "/api/billing/cancel",
        { method: "POST" },
      );
      setSubscriptionStatus("DELETED");
      setHasAsaasSubscription(false);
      setAccessEndsAt(result.paidThrough);
      setNotice(result.paidThrough
        ? `Assinatura cancelada. O acesso permanece até ${new Date(`${result.paidThrough.replace(" ", "T")}Z`).toLocaleDateString("pt-BR")}.`
        : "Assinatura cancelada. Não há período pago futuro registrado.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCancelling(false);
    }
  }

  async function requestRefund() {
    if (!latestPayment || !window.confirm(
      "Solicitar o estorno integral desta cobrança? O processamento pode levar até 10 dias úteis. O acesso só será revisto quando o Asaas confirmar o estorno.",
    )) return;
    setError("");
    setNotice("");
    setRequestingRefund(true);
    try {
      const result = await api<{
        status: "creating" | "uncertain" | "requested" | "completed" | "failed"
      }>("/api/billing/refund", {
        method: "POST",
        body: { paymentId: latestPayment.paymentId },
      });
      setLatestPayment({ ...latestPayment, refundStatus: result.status });
      setNotice(result.status === "completed"
        ? "O estorno integral foi confirmado pelo Asaas."
        : "Solicitação enviada ao Asaas. Acompanhe o status nesta tela.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRequestingRefund(false);
    }
  }

  const paymentState = (() => {
    if (!latestPayment) return null;
    if (latestPayment.chargebackStatus && latestPayment.chargebackStatus !== "REVERSED")
      return "Em contestação de pagamento";
    if (latestPayment.chargebackStatus === "REVERSED")
      return "Contestação revertida";
    if (latestPayment.refundStatus === "completed") return "Estorno concluído";
    if (latestPayment.refundStatus === "requested") return "Estorno em processamento";
    if (latestPayment.refundStatus === "uncertain") return "Estorno aguardando verificação";
    if (latestPayment.refundStatus === "failed") return "Estorno não concluído";
    if (latestPayment.providerStatus === "OVERDUE") return "Pagamento vencido";
    if (latestPayment.providerStatus === "REFUNDED") return "Estorno concluído";
    if (latestPayment.providerStatus === "REFUND_IN_PROGRESS") return "Estorno em processamento";
    if (latestPayment.paid) return "Pagamento confirmado";
    return "Pagamento pendente";
  })();

  const canRequestRefund = Boolean(
    isAdmin &&
    latestPayment?.paid &&
    ["CONFIRMED", "RECEIVED"].includes(latestPayment.providerStatus) &&
    !latestPayment.chargebackStatus &&
    (!latestPayment.refundStatus || latestPayment.refundStatus === "failed"),
  );

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow green">PLANOS AV FLOW</p>
          <h1>Escolha seu plano</h1>
          <p>{asaasSandbox
            ? "Ambiente isolado de testes Asaas; use somente dados fictícios."
            : environment === "production"
              ? "Assinaturas recorrentes processadas pelo Asaas."
              : "A contratação online está temporariamente indisponível."}</p>
        </div>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {notice && <p className="callout" role="status">{notice}</p>}
      {!isAdmin && <p className="callout" role="status">Somente o administrador da empresa pode contratar ou alterar o plano.</p>}
      <div style={{ display: "flex", gap: 8, margin: "12px 0" }} role="group" aria-label="Periodicidade">
        <button className={annual ? "button secondary" : "button"} disabled={changingAsaasPlan} onClick={() => setAnnual(false)}>Mensal</button>
        <button className={annual ? "button" : "button secondary"} disabled={!dynamic || changingAsaasPlan} onClick={() => setAnnual(true)}>Anual · 2 meses grátis</button>
      </div>
      {changingAsaasPlan && <p className="callout" role="status">
        A periodicidade {annual ? "anual" : "mensal"} da assinatura será mantida. A troca libera os recursos do novo plano imediatamente e altera o preço nas próximas cobranças; cobranças já emitidas não mudam.
      </p>}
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
              disabled={!isAdmin || !available.includes(plan.id) || loadingPlan !== null ||
                (changingAsaasPlan && currentPlan === plan.id) ||
                (hasAsaasSubscription && !changingAsaasPlan)}
              onClick={() => void subscribe(plan.id)}
            >
              <CreditCard size={16} />
              {loadingPlan === plan.id
                ? (changingAsaasPlan ? "Alterando plano..." : "Abrindo pagamento...")
                : changingAsaasPlan && currentPlan === plan.id
                  ? "Plano atual"
                  : available.includes(plan.id)
                    ? (changingAsaasPlan ? `Mudar para ${plan.name}` : asaasSandbox ? "Testar com Asaas" : "Assinar")
                    : "Indisponível"}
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
          <h3>{asaasSandbox ? "Checkout Asaas em testes" : "Cobrança e gestão pelo Asaas"}</h3>
          <p>{asaasSandbox
            ? "Homologação em Sandbox: use exclusivamente dados fictícios e cartões de teste do Asaas."
            : "Renovações, pagamentos em atraso, cancelamentos e estornos são atualizados automaticamente na sua conta."}</p>
          {asaasEnabled && asaasSandbox && isAdmin && <button
            className="button secondary"
            type="button"
            disabled={configuringWebhook}
            onClick={() => void configureWebhook()}
          >
            {configuringWebhook ? "Configurando webhook..." : `Configurar webhook${asaasSandbox ? " do Sandbox" : ""}`}
          </button>}
          {hasAsaasSubscription && isAdmin && <button
            className="button secondary"
            type="button"
            disabled={cancelling}
            onClick={() => void cancelSubscription()}
          >
            {cancelling ? "Cancelando..." : "Cancelar renovação"}
          </button>}
          {subscriptionStatus === "DELETED" && <p role="status">
            Assinatura cancelada. {accessEndsAt
              ? `O acesso permanece até ${new Date(`${accessEndsAt.replace(" ", "T")}Z`).toLocaleDateString("pt-BR")}.`
              : "Não há período pago futuro registrado."}
          </p>}
          {paymentState && <p className="callout" role="status">
            Último pagamento: {paymentState}.
            {latestPayment?.paidThrough && ` Acesso pago até ${new Date(`${latestPayment.paidThrough.replace(" ", "T")}Z`).toLocaleDateString("pt-BR")}.`}
          </p>}
          {canRequestRefund && <button
            className="button secondary"
            type="button"
            disabled={requestingRefund}
            onClick={() => void requestRefund()}
          >
            {requestingRefund ? "Solicitando estorno..." : "Solicitar estorno integral"}
          </button>}
          {!asaasEnabled && <p>As credenciais de produção ainda não estão configuradas. Nenhuma cobrança real será iniciada.</p>}
        </div>
      </section>
    </>
  );
}
