import {
  getAsaasSubscription,
  isAsaasConfigured,
  updateAsaasSubscription,
  AsaasRequestError,
} from "./asaas"
import { ANNUAL_MONTHS_CHARGED, PLAN_PRICES, type Cycle } from "./billing"
import { CheckoutUnavailable } from "./asaas-checkout"
import type { Env } from "./index"

type PlanChange = {
  id: string
  fromPlan: string
  fromAmount: number
  toPlan: string
  toAmount: number
  cycle: Cycle
  status: "creating" | "uncertain" | "failed" | "completed"
}

const cycleToAsaas = (cycle: Cycle) => cycle === "annual" ? "YEARLY" : "MONTHLY"

async function setChangeStatus(env: Env, id: string, status: PlanChange["status"]) {
  await env.DB.prepare(
    "UPDATE asaas_plan_changes SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('creating','uncertain')",
  ).bind(status, id).run()
}

export async function changeAsaasPlan(
  env: Env,
  organizationId: string,
  plan: string,
): Promise<{ plan: string; cycle: Cycle; amountCents: number }> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true")
    throw new CheckoutUnavailable("A troca de plano Asaas ainda não está disponível.")
  if (!Object.prototype.hasOwnProperty.call(PLAN_PRICES, plan))
    throw new CheckoutUnavailable("Plano inválido.")

  const current = await env.DB.prepare(
    `SELECT s.subscription_id subscriptionId,s.plan,s.cycle,s.current_amount_cents amount
     FROM asaas_billing_subscriptions s
     WHERE s.organization_id=? AND s.status='ACTIVE'`,
  ).bind(organizationId).first<{
    subscriptionId: string
    plan: string
    cycle: Cycle
    amount: number | null
  }>()
  if (!current || !current.amount || !["monthly", "annual"].includes(current.cycle) ||
      !Object.prototype.hasOwnProperty.call(PLAN_PRICES, current.plan))
    throw new CheckoutUnavailable("Não há assinatura Asaas válida para alterar.")
  if (current.plan === plan) throw new CheckoutUnavailable("Esse já é o plano atual.")

  const targetAmount = PLAN_PRICES[plan]!.cents *
    (current.cycle === "annual" ? ANNUAL_MONTHS_CHARGED : 1)
  const id = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO asaas_plan_changes
       (id,organization_id,from_plan,from_amount_cents,to_plan,to_amount_cents,cycle,status)
     VALUES(?,?,?,?,?,?,?,'creating') ON CONFLICT DO NOTHING`,
  ).bind(id, organizationId, current.plan, current.amount, plan, targetAmount, current.cycle).run()

  const change = await env.DB.prepare(
    `SELECT id,from_plan fromPlan,from_amount_cents fromAmount,to_plan toPlan,
       to_amount_cents toAmount,cycle,status
     FROM asaas_plan_changes WHERE organization_id=? AND status IN ('creating','uncertain')
     LIMIT 1`,
  ).bind(organizationId).first<PlanChange>()
  if (!change || change.toPlan !== plan || change.fromPlan !== current.plan ||
      change.fromAmount !== current.amount || change.cycle !== current.cycle)
    throw new CheckoutUnavailable("Há uma troca de plano pendente que requer verificação.")
  if (change.status === "creating" && change.id !== id)
    throw new CheckoutUnavailable("A troca de plano já está sendo processada.")

  let provider: Record<string, unknown>
  try {
    provider = await getAsaasSubscription(env, current.subscriptionId)
  } catch (error) {
    await setChangeStatus(env, change.id, "uncertain")
    console.error("asaas_plan_change_lookup_failed", {
      organizationId,
      status: error instanceof AsaasRequestError ? error.status : null,
    })
    throw new CheckoutUnavailable("Não foi possível verificar a assinatura; a alteração ficará bloqueada para revisão.")
  }

  const validIdentity = provider.id === current.subscriptionId &&
    provider.billingType === "CREDIT_CARD" && provider.cycle === cycleToAsaas(current.cycle)
  if (!validIdentity) {
    await setChangeStatus(env, change.id, "uncertain")
    throw new CheckoutUnavailable("Os dados da assinatura no Asaas não correspondem à conta.")
  }

  const providerValue = typeof provider.value === "number" && Number.isFinite(provider.value)
    ? Math.round(provider.value * 100)
    : null
  if (providerValue !== change.toAmount) {
    if (providerValue !== change.fromAmount || provider.status !== "ACTIVE") {
      await setChangeStatus(env, change.id, "uncertain")
      throw new CheckoutUnavailable("O valor atual da assinatura exige conciliação manual.")
    }

    try {
      provider = await updateAsaasSubscription(env, current.subscriptionId, {
        value: change.toAmount / 100,
        description: `AV Flow ${PLAN_PRICES[change.toPlan]!.name}`,
        updatePendingPayments: false,
      })
    } catch (error) {
      const definitive = error instanceof AsaasRequestError && !error.outcomeUncertain
      await setChangeStatus(env, change.id, definitive ? "failed" : "uncertain")
      console.error("asaas_plan_change_update_failed", {
        organizationId,
        status: error instanceof AsaasRequestError ? error.status : null,
        outcomeUncertain: !definitive,
      })
      throw new CheckoutUnavailable(definitive
        ? "O Asaas recusou a alteração de plano."
        : "O resultado da alteração precisa ser verificado antes de tentar novamente.")
    }
  }

  if (provider.id !== current.subscriptionId || provider.status !== "ACTIVE" ||
      provider.billingType !== "CREDIT_CARD" ||
      provider.cycle !== cycleToAsaas(current.cycle) ||
      typeof provider.value !== "number" || Math.round(provider.value * 100) !== change.toAmount) {
    await setChangeStatus(env, change.id, "uncertain")
    throw new CheckoutUnavailable("A alteração não pôde ser confirmada no Asaas.")
  }

  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE asaas_billing_subscriptions SET plan=?,current_amount_cents=?
       WHERE organization_id=? AND subscription_id=? AND plan=? AND current_amount_cents=? AND cycle=?`,
    ).bind(change.toPlan, change.toAmount, organizationId, current.subscriptionId,
      change.fromPlan, change.fromAmount, change.cycle),
    env.DB.prepare(
      `UPDATE asaas_plan_changes SET status='completed',updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND status IN ('creating','uncertain') AND EXISTS (
         SELECT 1 FROM asaas_billing_subscriptions WHERE organization_id=? AND subscription_id=?
           AND plan=? AND current_amount_cents=?
       )`,
    ).bind(change.id, organizationId, current.subscriptionId, change.toPlan, change.toAmount),
  ])
  if (!results[0]?.meta.changes) {
    const alreadyUpdated = await env.DB.prepare(
      "SELECT 1 done FROM asaas_billing_subscriptions WHERE organization_id=? AND subscription_id=? AND plan=? AND current_amount_cents=?",
    ).bind(organizationId, current.subscriptionId, change.toPlan, change.toAmount).first<{ done: number }>()
    if (!alreadyUpdated) {
      await setChangeStatus(env, change.id, "uncertain")
      throw new CheckoutUnavailable("A atualização precisa de conciliação antes de liberar o plano.")
    }
  }
  return { plan: change.toPlan, cycle: change.cycle, amountCents: change.toAmount }
}
