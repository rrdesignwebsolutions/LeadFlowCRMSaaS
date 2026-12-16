import { ANNUAL_MONTHS_CHARGED, PLAN_PRICES, type Cycle } from "./billing"
import { ASAAS_CHECKOUT_MINUTES, AsaasRequestError, createAsaasCheckout, isAsaasConfigured } from "./asaas"
import type { Env } from "./index"

export class CheckoutUnavailable extends Error {}

type CheckoutAttempt = {
  id: string
  plan: string
  cycle: Cycle
  status: string
  checkoutUrl: string | null
  usable: number
}

export async function createAccountAsaasCheckout(
  env: Env,
  organizationId: string,
  plan: string,
  cycle: Cycle,
): Promise<{ checkoutUrl: string }> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true")
    throw new CheckoutUnavailable("O pagamento Asaas ainda não está disponível.")
  if (!Object.prototype.hasOwnProperty.call(PLAN_PRICES, plan) ||
      !["monthly", "annual"].includes(cycle))
    throw new CheckoutUnavailable("Plano ou periodicidade inválidos.")

  const subscription = await env.DB.prepare(
    `SELECT status,COALESCE(period_ends_at>CURRENT_TIMESTAMP,0) valid,
       EXISTS(SELECT 1 FROM asaas_billing_subscriptions a
         WHERE a.organization_id=subscriptions.organization_id AND a.status='DELETED') canceledAsaas,
       CASE
         WHEN EXISTS(SELECT 1 FROM asaas_billing_subscriptions a
           WHERE a.organization_id=subscriptions.organization_id AND a.status='DELETED')
         THEN date(MAX(COALESCE(
           (SELECT MAX(p.paid_through) FROM asaas_billing_payments p
            JOIN asaas_billing_subscriptions a ON a.subscription_id=p.subscription_id
            WHERE a.organization_id=subscriptions.organization_id AND p.paid=1),
           period_ends_at,CURRENT_TIMESTAMP
         ),CURRENT_TIMESTAMP),'-3 hours','+1 day')
         WHEN status='trialing' AND period_ends_at>CURRENT_TIMESTAMP
         THEN date(period_ends_at,'-3 hours','+1 day')
         ELSE date('now','-3 hours')
       END firstDueDate
     FROM subscriptions WHERE organization_id=?`,
  ).bind(organizationId).first<{
    status: string
    valid: number
    canceledAsaas: number
    firstDueDate: string | null
  }>()
  if (!subscription?.firstDueDate ||
      (subscription.status !== "trialing" && subscription.valid === 1 && !subscription.canceledAsaas))
    throw new CheckoutUnavailable("Esta conta requer revisão antes de criar outra assinatura.")

  const attemptId = crypto.randomUUID()
  const amount = PLAN_PRICES[plan]!.cents * (cycle === "annual" ? ANNUAL_MONTHS_CHARGED : 1)
  const reserve = () => env.DB.prepare(
    `INSERT INTO asaas_checkout_attempts
      (id,organization_id,plan,cycle,amount_cents,first_due_date,status)
     SELECT ?,?,?,?,?,?,'creating'
      WHERE NOT EXISTS (SELECT 1 FROM asaas_billing_subscriptions
        WHERE organization_id=? AND status IN ('ACTIVE','INACTIVE'))
     ON CONFLICT DO NOTHING`,
  ).bind(attemptId, organizationId, plan, cycle, amount, subscription.firstDueDate, organizationId).run()
  let reserved = await reserve()

  if (!reserved.meta.changes) {
    const existing = await env.DB.prepare(
      `SELECT id,plan,cycle,status,checkout_url checkoutUrl,
         COALESCE(datetime(created_at,'+' || ? || ' minutes')>CURRENT_TIMESTAMP,0) usable
       FROM asaas_checkout_attempts
       WHERE organization_id=? AND status IN ('creating','ready','uncertain','completed')`,
    ).bind(ASAAS_CHECKOUT_MINUTES, organizationId).first<CheckoutAttempt>()
    if (existing?.status === "ready" && existing.usable === 1 &&
        existing.plan === plan && existing.cycle === cycle && existing.checkoutUrl)
      return { checkoutUrl: existing.checkoutUrl }
    if (existing && existing.usable === 0 &&
        ["creating", "ready", "uncertain"].includes(existing.status)) {
      await env.DB.prepare(
        `UPDATE asaas_checkout_attempts SET status='expired',updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND status IN ('creating','ready','uncertain')
           AND datetime(created_at,'+' || ? || ' minutes')<=CURRENT_TIMESTAMP`,
      ).bind(existing.id, ASAAS_CHECKOUT_MINUTES).run()
      reserved = await reserve()
    }
    if (!reserved.meta.changes)
      throw new CheckoutUnavailable("A contratação anterior ainda está sendo processada. Tente novamente em instantes.")
  }

  let checkout: { id: string; url: string }
  try {
    checkout = await createAsaasCheckout(env, {
      reference: attemptId,
      plan,
      cycle,
      firstDueDate: subscription.firstDueDate,
      returnUrl: `${env.APP_ORIGIN}/?asaas_checkout=${encodeURIComponent(attemptId)}`,
    })
  } catch (error) {
    const definitive = error instanceof AsaasRequestError && !error.outcomeUncertain
    await env.DB.prepare(
      "UPDATE asaas_checkout_attempts SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='creating'",
    ).bind(definitive ? "failed" : "uncertain", attemptId).run()
    console.error("asaas_checkout_create_failed", {
      attemptId,
      status: error instanceof AsaasRequestError ? error.status : null,
      outcomeUncertain: !definitive,
    })
    throw new CheckoutUnavailable(definitive
      ? "Não foi possível criar o checkout. Tente novamente."
      : "O resultado do checkout precisa ser verificado antes de tentar novamente.")
  }

  const updated = await env.DB.prepare(
    `UPDATE asaas_checkout_attempts SET status='ready',checkout_id=?,checkout_url=?,updated_at=CURRENT_TIMESTAMP
     WHERE id=? AND status='creating' AND (checkout_id IS NULL OR checkout_id=?)
       AND NOT EXISTS (SELECT 1 FROM asaas_public_checkouts WHERE checkout_id=?)`,
  ).bind(checkout.id, checkout.url, attemptId, checkout.id, checkout.id).run()
  if (!updated.meta.changes)
    throw new CheckoutUnavailable("A contratação precisa ser verificada antes de continuar.")
  return { checkoutUrl: checkout.url }
}
