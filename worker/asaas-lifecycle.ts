import {
  AsaasRequestError,
  deleteAsaasSubscription,
  getAsaasPayment,
  getAsaasSubscription,
  isAsaasConfigured,
  refundAsaasPayment,
} from "./asaas"
import { CheckoutUnavailable } from "./asaas-checkout"
import type { Env } from "./index"

export async function cancelAsaasSubscription(
  env: Env,
  organizationId: string,
): Promise<{ canceled: true; paidThrough: string | null }> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true")
    throw new CheckoutUnavailable("O cancelamento Asaas ainda não está disponível.")

  const current = await env.DB.prepare(
    `SELECT subscription_id subscriptionId,status
     FROM asaas_billing_subscriptions
     WHERE organization_id=? ORDER BY created_at DESC LIMIT 1`,
  ).bind(organizationId).first<{ subscriptionId: string; status: string }>()
  if (!current) throw new CheckoutUnavailable("Não há assinatura Asaas para cancelar.")

  if (current.status !== "DELETED") {
    try {
      const provider = await getAsaasSubscription(env, current.subscriptionId)
      if (provider.id !== current.subscriptionId)
        throw new CheckoutUnavailable("A assinatura no Asaas não corresponde à empresa.")
      if (provider.status !== "DELETED" && provider.deleted !== true) {
        const deleted = await deleteAsaasSubscription(env, current.subscriptionId)
        if (deleted.id !== current.subscriptionId || deleted.deleted !== true)
          throw new CheckoutUnavailable("O Asaas não confirmou o cancelamento.")
      }
    } catch (error) {
      if (!(error instanceof AsaasRequestError && error.status === 404))
        throw error
    }

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE asaas_billing_subscriptions SET status='DELETED',
           canceled_at=COALESCE(canceled_at,CURRENT_TIMESTAMP)
         WHERE subscription_id=?`,
      ).bind(current.subscriptionId),
      env.DB.prepare(
        `UPDATE asaas_checkout_attempts SET status='canceled',updated_at=CURRENT_TIMESTAMP
         WHERE checkout_id=(SELECT checkout_id FROM asaas_billing_subscriptions WHERE subscription_id=?)`,
      ).bind(current.subscriptionId),
    ])
  }

  const payment = await env.DB.prepare(
    `SELECT MAX(paid_through) paidThrough FROM asaas_billing_payments
     WHERE subscription_id=? AND paid=1`,
  ).bind(current.subscriptionId).first<{ paidThrough: string | null }>()
  return { canceled: true, paidThrough: payment?.paidThrough ?? null }
}

type RefundAttempt = {
  status: "creating" | "uncertain" | "requested" | "completed" | "failed"
}

function refundState(payment: Record<string, unknown>, amountCents: number) {
  const refunds = payment.refunds
  if (refunds !== undefined && refunds !== null && !Array.isArray(refunds))
    throw new CheckoutUnavailable("O Asaas retornou dados de estorno inválidos.")

  let completedCents = 0
  let pending = false
  for (const refund of (Array.isArray(refunds) ? refunds : [])) {
    if (!refund || typeof refund !== "object" || !("status" in refund))
      throw new CheckoutUnavailable("O Asaas retornou dados de estorno inválidos.")
    if (refund.status === "PENDING") pending = true
    if (refund.status === "DONE" && "value" in refund &&
        typeof refund.value === "number" && Number.isFinite(refund.value))
      completedCents += Math.round(refund.value * 100)
  }
  if (payment.status === "REFUNDED" || completedCents >= amountCents)
    return "completed" as const
  return pending ? "requested" as const : null
}

export async function requestAsaasRefund(
  env: Env,
  organizationId: string,
  paymentId: string,
  requestedBy: string,
): Promise<{ status: RefundAttempt["status"] }> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true")
    throw new CheckoutUnavailable("O estorno Asaas ainda não está disponível.")
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(paymentId))
    throw new CheckoutUnavailable("Cobrança inválida.")

  const local = await env.DB.prepare(
    `SELECT p.payment_id paymentId,p.amount_cents amount,p.provider_status providerStatus,
       p.chargeback_status chargebackStatus,p.paid,s.subscription_id subscriptionId
     FROM asaas_billing_payments p
     JOIN asaas_billing_subscriptions s ON s.subscription_id=p.subscription_id
     WHERE p.payment_id=? AND s.organization_id=?`,
  ).bind(paymentId, organizationId).first<{
    paymentId: string
    amount: number
    providerStatus: string
    chargebackStatus: string | null
    paid: number
    subscriptionId: string
  }>()
  if (!local || local.paid !== 1)
    throw new CheckoutUnavailable("Só é possível solicitar estorno de uma cobrança paga e vinculada à empresa.")

  const attemptId = crypto.randomUUID()
  const reserved = await env.DB.prepare(
    `INSERT INTO asaas_refund_attempts(id,organization_id,payment_id,status,requested_by)
     VALUES(?,?,?,'creating',?) ON CONFLICT DO NOTHING`,
  ).bind(attemptId, organizationId, paymentId, requestedBy).run()
  if (!reserved.meta.changes) {
    const existing = await env.DB.prepare(
      `SELECT status FROM asaas_refund_attempts WHERE payment_id=?
       AND status IN ('creating','uncertain','requested','completed')`,
    ).bind(paymentId).first<RefundAttempt>()
    if (existing) return { status: existing.status }
    throw new CheckoutUnavailable("O estorno anterior precisa ser revisado antes de tentar novamente.")
  }

  let payment: Record<string, unknown>
  try {
    payment = await getAsaasPayment(env, paymentId)
  } catch (error) {
    await setRefundStatus(env, attemptId, error instanceof AsaasRequestError && !error.outcomeUncertain ? "failed" : "uncertain")
    throw new CheckoutUnavailable("Não foi possível verificar a cobrança no Asaas.")
  }

  const original = payment.originalValue === null || payment.originalValue === undefined
    ? payment.value
    : payment.originalValue
  if (payment.id !== paymentId || payment.subscription !== local.subscriptionId ||
      payment.billingType !== "CREDIT_CARD" || !["CONFIRMED", "RECEIVED"].includes(String(payment.status)) ||
      typeof original !== "number" || Math.round(original * 100) !== local.amount ||
      (payment.deleted !== false) ||
      (payment.chargeback !== null && payment.chargeback !== undefined &&
        !(typeof payment.chargeback === "object" && "status" in payment.chargeback &&
          payment.chargeback.status === "REVERSED"))) {
    await setRefundStatus(env, attemptId, "failed")
    throw new CheckoutUnavailable("A cobrança não está elegível para estorno.")
  }

  const existingRefund = refundState(payment, local.amount)
  if (existingRefund) {
    await setRefundStatus(env, attemptId, existingRefund)
    return { status: existingRefund }
  }

  try {
    const result = await refundAsaasPayment(env, paymentId)
    if (result.id !== paymentId) {
      await setRefundStatus(env, attemptId, "uncertain")
      throw new CheckoutUnavailable("O resultado do estorno precisa ser verificado no Asaas.")
    }
    const state = refundState(result, local.amount)
    if (!state) {
      await setRefundStatus(env, attemptId, "uncertain")
      throw new CheckoutUnavailable("O Asaas não confirmou o processamento do estorno.")
    }
    await setRefundStatus(env, attemptId, state)
    return { status: state }
  } catch (error) {
    if (error instanceof CheckoutUnavailable) throw error
    const definitive = error instanceof AsaasRequestError && !error.outcomeUncertain
    await setRefundStatus(env, attemptId, definitive ? "failed" : "uncertain")
    throw new CheckoutUnavailable(definitive
      ? "O Asaas recusou o estorno."
      : "O resultado do estorno precisa ser verificado antes de tentar novamente.")
  }
}

async function setRefundStatus(
  env: Env,
  attemptId: string,
  status: RefundAttempt["status"],
) {
  await env.DB.prepare(
    "UPDATE asaas_refund_attempts SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
  ).bind(status, attemptId).run()
}
