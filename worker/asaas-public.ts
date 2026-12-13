import {
  ASAAS_CHECKOUT_MINUTES,
  AsaasRequestError,
  createAsaasCheckout,
  isAsaasConfigured,
} from "./asaas"
import { CheckoutUnavailable } from "./asaas-checkout"
import { ANNUAL_MONTHS_CHARGED, PLAN_PRICES, type Cycle } from "./billing"
import { sha256, type Env } from "./index"

type PublicAttempt = {
  reference: string
  plan: string
  cycle: Cycle
  firstDueDate: string
  status: string
  checkoutUrl: string | null
  usable: number
}

export async function createPublicAsaasCheckout(
  env: Env,
  token: string,
  plan: string,
  cycle: Cycle,
): Promise<{ checkoutUrl: string; reference: string }> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true" ||
      env.ASAAS_PUBLIC_CHECKOUT_ENABLED !== "true" || !env.ASAAS_API_KEY)
    throw new CheckoutUnavailable("O pagamento Asaas ainda não está disponível.")
  if (!/^asaas_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token) ||
      !Object.prototype.hasOwnProperty.call(PLAN_PRICES, plan) ||
      !["monthly", "annual"].includes(cycle))
    throw new CheckoutUnavailable("Pedido de pagamento inválido.")

  const hash = await sha256(token)
  const reference = crypto.randomUUID()
  const amount = PLAN_PRICES[plan]!.cents * (cycle === "annual" ? ANNUAL_MONTHS_CHARGED : 1)
  const reserved = await env.DB.prepare(
    `INSERT INTO asaas_public_checkouts(token_hash,reference,plan,cycle,amount_cents,first_due_date,status)
     VALUES(?,?,?,?,?,date('now','-3 hours'),'creating') ON CONFLICT(token_hash) DO NOTHING`,
  ).bind(hash, reference, plan, cycle, amount).run()

  const attempt = await env.DB.prepare(
    `SELECT reference,plan,cycle,first_due_date firstDueDate,status,checkout_url checkoutUrl,
       COALESCE(datetime(created_at,'+' || ? || ' minutes')>CURRENT_TIMESTAMP,0) usable
     FROM asaas_public_checkouts WHERE token_hash=?`,
  ).bind(ASAAS_CHECKOUT_MINUTES, hash).first<PublicAttempt>()
  if (!attempt || attempt.plan !== plan || attempt.cycle !== cycle)
    throw new CheckoutUnavailable("Este pedido não pode ser usado para outro plano ou período.")

  if (!reserved.meta.changes) {
    if (attempt.status === "ready" && attempt.usable === 1 && attempt.checkoutUrl)
      return { checkoutUrl: attempt.checkoutUrl, reference: attempt.reference }
    throw new CheckoutUnavailable("Esta contratação já está em andamento ou precisa de revisão.")
  }

  let checkout: { id: string; url: string }
  try {
    checkout = await createAsaasCheckout(env, {
      reference: attempt.reference,
      plan,
      cycle,
      firstDueDate: attempt.firstDueDate,
      returnUrl: `${env.APP_ORIGIN}/vendas?asaas_ref=${encodeURIComponent(attempt.reference)}`,
    })
  } catch (error) {
    const definitive = error instanceof AsaasRequestError && !error.outcomeUncertain
    await env.DB.prepare(
      "UPDATE asaas_public_checkouts SET status=?,updated_at=CURRENT_TIMESTAMP WHERE token_hash=? AND status='creating'",
    ).bind(definitive ? "failed" : "uncertain", hash).run()
    console.error("asaas_public_checkout_create_failed", {
      reference: attempt.reference,
      status: error instanceof AsaasRequestError ? error.status : null,
      outcomeUncertain: !definitive,
    })
    throw new CheckoutUnavailable(definitive
      ? "Não foi possível criar o checkout."
      : "O resultado do checkout precisa ser verificado antes de tentar novamente.")
  }

  const updated = await env.DB.prepare(
    `UPDATE asaas_public_checkouts SET status=CASE WHEN status='creating' THEN 'ready' ELSE status END,
       checkout_id=?,checkout_url=?,updated_at=CURRENT_TIMESTAMP
    WHERE token_hash=? AND status IN ('creating','completed') AND (checkout_id IS NULL OR checkout_id=?)
      AND NOT EXISTS (SELECT 1 FROM asaas_checkout_attempts WHERE checkout_id=?)`,
  ).bind(checkout.id, checkout.url, hash, checkout.id, checkout.id).run()
  if (!updated.meta.changes)
    throw new CheckoutUnavailable("A contratação precisa ser verificada antes de continuar.")
  return { checkoutUrl: checkout.url, reference: attempt.reference }
}

export async function claimPublicAsaasCheckout(env: Env, token: string, organizationId: string): Promise<boolean> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true" ||
      env.ASAAS_PUBLIC_CHECKOUT_ENABLED !== "true" || !env.ASAAS_API_KEY)
    throw new CheckoutUnavailable("O pagamento Asaas ainda não está disponível.")
  if (!/^asaas_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token))
    throw new CheckoutUnavailable("Pedido de pagamento inválido.")

  const hash = await sha256(token)
  const claimNonce = crypto.randomUUID()
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE asaas_public_checkouts SET claimed_organization_id=?,claimed_at=CURRENT_TIMESTAMP,claim_nonce=?
       WHERE token_hash=? AND status='completed' AND claimed_organization_id IS NULL
         AND EXISTS (
           SELECT 1 FROM subscriptions WHERE organization_id=?
             AND (period_ends_at IS NULL OR period_ends_at<=CURRENT_TIMESTAMP)
         )
         AND NOT EXISTS (SELECT 1 FROM asaas_billing_subscriptions
           WHERE organization_id=? AND status IN ('ACTIVE','INACTIVE'))
         AND NOT EXISTS (
           SELECT 1 FROM asaas_checkout_attempts WHERE organization_id=?
             AND status IN ('creating','ready','uncertain','completed')
         )
         AND EXISTS (
           SELECT 1 FROM asaas_public_subscriptions s JOIN asaas_public_payments p
             ON p.subscription_id=s.subscription_id
           WHERE s.reference=asaas_public_checkouts.reference AND p.paid=1 AND p.paid_through>CURRENT_TIMESTAMP
             AND NOT EXISTS (
               SELECT 1 FROM asaas_events e WHERE e.payment_id=p.payment_id AND e.status='pending'
                 AND e.event IN ('PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED','PAYMENT_REFUND_IN_PROGRESS',
                   'PAYMENT_CHARGEBACK_REQUESTED','PAYMENT_CHARGEBACK_DISPUTE',
                   'PAYMENT_AWAITING_CHARGEBACK_REVERSAL','PAYMENT_DELETED','PAYMENT_RECEIVED_IN_CASH_UNDONE')
             )
             AND NOT EXISTS (
               SELECT 1 FROM asaas_billing_payments existing WHERE existing.payment_id=p.payment_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM asaas_reconcile_locks l
               WHERE l.subscription_id=s.subscription_id AND l.locked_until>CURRENT_TIMESTAMP
             )
         )`,
    ).bind(organizationId, claimNonce, hash, organizationId, organizationId, organizationId),
    env.DB.prepare(
      `INSERT INTO asaas_checkout_attempts
       (id,organization_id,plan,cycle,amount_cents,first_due_date,status,checkout_id,checkout_url,created_at)
       SELECT c.reference,c.claimed_organization_id,c.plan,c.cycle,c.amount_cents,c.first_due_date,
         CASE WHEN s.status='DELETED' THEN 'canceled' ELSE 'completed' END,c.checkout_id,c.checkout_url,c.created_at
       FROM asaas_public_checkouts c JOIN asaas_public_subscriptions s ON s.reference=c.reference
       WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?`,
    ).bind(hash, organizationId, claimNonce),
    env.DB.prepare(
      `INSERT INTO asaas_billing_subscriptions
       (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents,status,canceled_at)
       SELECT c.claimed_organization_id,s.subscription_id,s.checkout_id,c.plan,c.cycle,c.amount_cents,s.status,s.canceled_at
       FROM asaas_public_subscriptions s JOIN asaas_public_checkouts c ON c.reference=s.reference
       WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?`,
    ).bind(hash, organizationId, claimNonce),
    env.DB.prepare(
      `INSERT INTO asaas_billing_payments
       (payment_id,subscription_id,due_date,amount_cents,paid,paid_through,provider_status,chargeback_status,sync_token,updated_at)
       SELECT p.payment_id,p.subscription_id,p.due_date,p.amount_cents,p.paid,p.paid_through,
         p.provider_status,p.chargeback_status,p.sync_token,p.updated_at
       FROM asaas_public_payments p JOIN asaas_public_subscriptions s ON s.subscription_id=p.subscription_id
       JOIN asaas_public_checkouts c ON c.reference=s.reference
       WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?`,
    ).bind(hash, organizationId, claimNonce),
    env.DB.prepare(
      `DELETE FROM asaas_public_payments WHERE subscription_id IN (
         SELECT s.subscription_id FROM asaas_public_subscriptions s
         JOIN asaas_public_checkouts c ON c.reference=s.reference
         WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?
       )`,
    ).bind(hash, organizationId, claimNonce),
    env.DB.prepare(
      `DELETE FROM asaas_public_subscriptions WHERE reference IN (
         SELECT reference FROM asaas_public_checkouts WHERE token_hash=? AND claimed_organization_id=? AND claim_nonce=?
       )`,
    ).bind(hash, organizationId, claimNonce),
  ])
  if (results[0]?.meta.changes) return true

  const claimed = await env.DB.prepare(
    `SELECT 1 linked FROM asaas_public_checkouts c
     JOIN asaas_billing_subscriptions s ON s.organization_id=c.claimed_organization_id AND s.checkout_id=c.checkout_id
     WHERE c.token_hash=? AND c.claimed_organization_id=?`,
  ).bind(hash, organizationId).first<{ linked: number }>()
  return claimed !== null
}

export async function publicAsaasCheckoutStatus(
  env: Env,
  token: string,
): Promise<{ status: "pending" | "paid" | "claimed"; plan: string } | null> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true" ||
      env.ASAAS_PUBLIC_CHECKOUT_ENABLED !== "true" || !env.ASAAS_API_KEY)
    throw new CheckoutUnavailable("O pagamento Asaas ainda não está disponível.")
  if (!/^asaas_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token))
    return null
  const hash = await sha256(token)
  return env.DB.prepare(
    `SELECT CASE WHEN c.claimed_organization_id IS NOT NULL THEN 'claimed'
         WHEN EXISTS (
           SELECT 1 FROM asaas_public_subscriptions s JOIN asaas_public_payments p
             ON p.subscription_id=s.subscription_id
           WHERE s.reference=c.reference AND p.paid=1 AND p.paid_through>CURRENT_TIMESTAMP
             AND NOT EXISTS (
               SELECT 1 FROM asaas_events e WHERE e.payment_id=p.payment_id AND e.status='pending'
                 AND e.event IN ('PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED','PAYMENT_REFUND_IN_PROGRESS',
                   'PAYMENT_CHARGEBACK_REQUESTED','PAYMENT_CHARGEBACK_DISPUTE',
                   'PAYMENT_AWAITING_CHARGEBACK_REVERSAL','PAYMENT_DELETED','PAYMENT_RECEIVED_IN_CASH_UNDONE')
             )
             AND NOT EXISTS (
               SELECT 1 FROM asaas_reconcile_locks l
               WHERE l.subscription_id=s.subscription_id AND l.locked_until>CURRENT_TIMESTAMP
             )
         ) THEN 'paid' ELSE 'pending' END status,plan
     FROM asaas_public_checkouts c WHERE token_hash=?`,
  ).bind(hash).first<{ status: "pending" | "paid" | "claimed"; plan: string }>()
}

export async function registerPublicAsaasCheckout(
  env: Env,
  input: {
    token: string
    organizationId: string
    userId: string
    company: string
    slug: string
    name: string
    email: string
    passwordHash: string
    passwordSalt: string
  },
): Promise<boolean> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true" ||
      env.ASAAS_PUBLIC_CHECKOUT_ENABLED !== "true" || !env.ASAAS_API_KEY)
    throw new CheckoutUnavailable("O pagamento Asaas ainda não está disponível.")
  if (!/^asaas_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.token))
    throw new CheckoutUnavailable("Pedido de pagamento inválido.")

  const hash = await sha256(input.token)
  const nonce = crypto.randomUUID()
  const result = await env.DB.batch([
    env.DB.prepare(
      `UPDATE asaas_public_checkouts SET claimed_organization_id=?,claimed_at=CURRENT_TIMESTAMP,claim_nonce=?
       WHERE token_hash=? AND status='completed' AND claimed_organization_id IS NULL
         AND EXISTS (
           SELECT 1 FROM asaas_public_subscriptions s JOIN asaas_public_payments p
             ON p.subscription_id=s.subscription_id
           WHERE s.reference=asaas_public_checkouts.reference AND p.paid=1 AND p.paid_through>CURRENT_TIMESTAMP
             AND NOT EXISTS (
               SELECT 1 FROM asaas_events e WHERE e.payment_id=p.payment_id AND e.status='pending'
                 AND e.event IN ('PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED','PAYMENT_REFUND_IN_PROGRESS',
                   'PAYMENT_CHARGEBACK_REQUESTED','PAYMENT_CHARGEBACK_DISPUTE',
                   'PAYMENT_AWAITING_CHARGEBACK_REVERSAL','PAYMENT_DELETED','PAYMENT_RECEIVED_IN_CASH_UNDONE')
             )
             AND NOT EXISTS (
               SELECT 1 FROM asaas_reconcile_locks l
               WHERE l.subscription_id=s.subscription_id AND l.locked_until>CURRENT_TIMESTAMP
             )
         )`,
    ).bind(input.organizationId, nonce, hash),
    env.DB.prepare(
      `INSERT INTO organizations(id,name,slug)
       SELECT claimed_organization_id,?,? FROM asaas_public_checkouts
       WHERE token_hash=? AND claimed_organization_id=? AND claim_nonce=?`,
    ).bind(input.company, input.slug, hash, input.organizationId, nonce),
    env.DB.prepare(
      `INSERT INTO users(id,email,name,password_hash,password_salt)
       SELECT ?,?,?,?,? WHERE EXISTS (
         SELECT 1 FROM asaas_public_checkouts WHERE token_hash=? AND claimed_organization_id=? AND claim_nonce=?
       )`,
    ).bind(input.userId, input.email, input.name, input.passwordHash, input.passwordSalt, hash, input.organizationId, nonce),
    env.DB.prepare(
      `INSERT INTO organization_members(organization_id,user_id,role)
       SELECT ?,?,'admin' WHERE EXISTS (
         SELECT 1 FROM asaas_public_checkouts WHERE token_hash=? AND claimed_organization_id=? AND claim_nonce=?
       )`,
    ).bind(input.organizationId, input.userId, hash, input.organizationId, nonce),
    env.DB.prepare(
      `INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
       SELECT ?,claimed_organization_id,'expired',plan,CURRENT_TIMESTAMP FROM asaas_public_checkouts
       WHERE token_hash=? AND claimed_organization_id=? AND claim_nonce=?`,
    ).bind(crypto.randomUUID(), hash, input.organizationId, nonce),
    env.DB.prepare(
      `INSERT INTO asaas_checkout_attempts
       (id,organization_id,plan,cycle,amount_cents,first_due_date,status,checkout_id,checkout_url,created_at)
       SELECT c.reference,c.claimed_organization_id,c.plan,c.cycle,c.amount_cents,c.first_due_date,
         CASE WHEN s.status='DELETED' THEN 'canceled' ELSE 'completed' END,c.checkout_id,c.checkout_url,c.created_at
       FROM asaas_public_checkouts c JOIN asaas_public_subscriptions s ON s.reference=c.reference
       WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?`,
    ).bind(hash, input.organizationId, nonce),
    env.DB.prepare(
      `INSERT INTO asaas_billing_subscriptions
       (organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents,status,canceled_at)
       SELECT c.claimed_organization_id,s.subscription_id,s.checkout_id,c.plan,c.cycle,c.amount_cents,s.status,s.canceled_at
       FROM asaas_public_subscriptions s JOIN asaas_public_checkouts c ON c.reference=s.reference
       WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?`,
    ).bind(hash, input.organizationId, nonce),
    env.DB.prepare(
      `INSERT INTO asaas_billing_payments
       (payment_id,subscription_id,due_date,amount_cents,paid,paid_through,provider_status,chargeback_status,sync_token,updated_at)
       SELECT p.payment_id,p.subscription_id,p.due_date,p.amount_cents,p.paid,p.paid_through,
         p.provider_status,p.chargeback_status,p.sync_token,p.updated_at
       FROM asaas_public_payments p JOIN asaas_public_subscriptions s ON s.subscription_id=p.subscription_id
       JOIN asaas_public_checkouts c ON c.reference=s.reference
       WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?`,
    ).bind(hash, input.organizationId, nonce),
    env.DB.prepare(
      `DELETE FROM asaas_public_payments WHERE subscription_id IN (
         SELECT s.subscription_id FROM asaas_public_subscriptions s
         JOIN asaas_public_checkouts c ON c.reference=s.reference
         WHERE c.token_hash=? AND c.claimed_organization_id=? AND c.claim_nonce=?
       )`,
    ).bind(hash, input.organizationId, nonce),
    env.DB.prepare(
      `DELETE FROM asaas_public_subscriptions WHERE reference IN (
         SELECT reference FROM asaas_public_checkouts WHERE token_hash=? AND claimed_organization_id=? AND claim_nonce=?
       )`,
    ).bind(hash, input.organizationId, nonce),
  ])
  return Boolean(result[0]?.meta.changes)
}
