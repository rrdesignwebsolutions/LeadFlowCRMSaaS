import { getAsaasPayment, getAsaasSubscription } from "./asaas"
import type { Env } from "./index"

const PAYMENT_EVENTS = [
  "PAYMENT_CREATED", "PAYMENT_UPDATED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED",
  "PAYMENT_OVERDUE", "PAYMENT_DELETED", "PAYMENT_RESTORED", "PAYMENT_REFUNDED",
  "PAYMENT_PARTIALLY_REFUNDED", "PAYMENT_REFUND_IN_PROGRESS", "PAYMENT_REFUND_DENIED",
  "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE",
  "PAYMENT_AWAITING_CHARGEBACK_REVERSAL", "PAYMENT_RECEIVED_IN_CASH_UNDONE",
]

type PendingEvent = {
  event: string
  checkoutId: string | null
  checkoutReference: string | null
  subscriptionId: string | null
  paymentId: string | null
}

type Attempt = {
  id: string
  amount: number
  cycle: string
}

export async function processPendingAsaasEvents(env: Env): Promise<void> {
  if (env.ASAAS_ENVIRONMENT !== "sandbox" || !env.ASAAS_API_KEY)
    throw new Error("Conciliação Asaas indisponível.")

  const pending = await env.DB.prepare(
    `SELECT id FROM asaas_events
     WHERE status='pending' AND (
       event IN ('CHECKOUT_CREATED','SUBSCRIPTION_CREATED')
       OR event IN (${PAYMENT_EVENTS.map(() => "?").join(",")})
     )
       AND next_attempt_at<=CURRENT_TIMESTAMP
     ORDER BY next_attempt_at,received_at,id LIMIT 25`,
  ).bind(...PAYMENT_EVENTS).all<{ id: string }>()

  for (const { id } of pending.results) {
    const claimed = await env.DB.prepare(
      `UPDATE asaas_events
       SET attempt_count=attempt_count+1,next_attempt_at=datetime('now','+5 minutes')
       WHERE id=? AND status='pending' AND next_attempt_at<=CURRENT_TIMESTAMP
       RETURNING id`,
    ).bind(id).first<{ id: string }>()
    if (!claimed) continue
    try {
      await reconcileAsaasEvent(env, id)
    } catch (error) {
      console.error("asaas_event_reconcile_failed", {
        eventId: id,
        errorType: error instanceof Error ? error.name : "unknown",
      })
    }
  }
}

async function linkAsaasSubscription(env: Env, subscriptionId: string): Promise<string | null> {
  const subscription = await getAsaasSubscription(env, subscriptionId)
  if (subscription.id !== subscriptionId ||
      typeof subscription.checkoutSession !== "string" ||
      !subscription.checkoutSession ||
      subscription.billingType !== "CREDIT_CARD" ||
      typeof subscription.value !== "number" || !Number.isFinite(subscription.value))
    return null

  const checkoutId = subscription.checkoutSession
  const attempt = await env.DB.prepare(
    `SELECT id,amount_cents amount,cycle FROM asaas_checkout_attempts
     WHERE checkout_id=? AND status IN ('creating','ready','uncertain','completed')`,
  ).bind(checkoutId).first<Attempt>()
  if (!attempt || subscription.cycle !== (attempt.cycle === "annual" ? "YEARLY" : "MONTHLY") ||
      Math.abs(subscription.value * 100 - attempt.amount) > 0.000001)
    return null

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO asaas_subscriptions(organization_id,subscription_id,checkout_id,plan,cycle)
       SELECT organization_id,?,checkout_id,plan,cycle FROM asaas_checkout_attempts
       WHERE id=? AND checkout_id=? AND amount_cents=? AND cycle=?
         AND status IN ('creating','ready','uncertain','completed')
       ON CONFLICT DO NOTHING`,
    ).bind(subscriptionId, attempt.id, checkoutId, attempt.amount, attempt.cycle),
    env.DB.prepare(
      `UPDATE asaas_checkout_attempts SET status='completed',updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND checkout_id=? AND EXISTS (
         SELECT 1 FROM asaas_subscriptions
         WHERE organization_id=asaas_checkout_attempts.organization_id
           AND checkout_id=? AND subscription_id=?
       )`,
    ).bind(attempt.id, checkoutId, checkoutId, subscriptionId),
  ])
  const linked = await env.DB.prepare(
    `SELECT 1 linked FROM asaas_subscriptions s JOIN asaas_checkout_attempts a
       ON a.organization_id=s.organization_id AND a.checkout_id=s.checkout_id
     WHERE s.subscription_id=? AND s.checkout_id=? AND a.id=? AND a.status='completed'`,
  ).bind(subscriptionId, checkoutId, attempt.id).first<{ linked: number }>()
  return linked ? checkoutId : null
}

export async function reconcileAsaasEvent(env: Env, eventId: string): Promise<boolean> {
  if (env.ASAAS_ENVIRONMENT !== "sandbox" || !env.ASAAS_API_KEY)
    throw new Error("Conciliação Asaas indisponível.")

  const event = await env.DB.prepare(
    `SELECT event,checkout_id checkoutId,checkout_reference checkoutReference,
      subscription_id subscriptionId,payment_id paymentId
     FROM asaas_events WHERE id=? AND status='pending'`,
  ).bind(eventId).first<PendingEvent>()
  if (!event) return false

  if (event.event === "CHECKOUT_CREATED" && event.checkoutId && event.checkoutReference) {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE asaas_checkout_attempts SET checkout_id=?,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND status IN ('creating','uncertain')
           AND (checkout_id IS NULL OR checkout_id=?)`,
      ).bind(event.checkoutId, event.checkoutReference, event.checkoutId),
      env.DB.prepare(
        `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
         WHERE id=? AND status='pending' AND EXISTS (
           SELECT 1 FROM asaas_checkout_attempts WHERE id=? AND checkout_id=?
         )`,
      ).bind(eventId, event.checkoutReference, event.checkoutId),
    ])
  } else if (event.event === "SUBSCRIPTION_CREATED" && event.subscriptionId) {
    const checkoutId = await linkAsaasSubscription(env, event.subscriptionId)
    if (!checkoutId) return false
    await env.DB.prepare(
      `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
       WHERE id=? AND status='pending' AND EXISTS (
         SELECT 1 FROM asaas_subscriptions WHERE checkout_id=? AND subscription_id=?
       )`,
    ).bind(eventId, checkoutId, event.subscriptionId).run()
  } else if (PAYMENT_EVENTS.includes(event.event) && event.subscriptionId && event.paymentId) {
    const linked = await env.DB.prepare(
      "SELECT 1 linked FROM asaas_subscriptions WHERE subscription_id=?",
    ).bind(event.subscriptionId).first<{ linked: number }>()
    if (!linked && !await linkAsaasSubscription(env, event.subscriptionId)) return false
    return reconcilePayment(env, eventId, event.event, event.subscriptionId, event.paymentId)
  } else {
    return false
  }

  function paidThrough(dueDate: string, firstDueDate: string, cycle: string): string | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !/^\d{4}-\d{2}-\d{2}$/.test(firstDueDate) ||
        (cycle !== "monthly" && cycle !== "annual"))
      return null
    const date = new Date(`${dueDate}T00:00:00.000Z`)
    const first = new Date(`${firstDueDate}T00:00:00.000Z`)
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dueDate ||
        Number.isNaN(first.getTime()) || first.toISOString().slice(0, 10) !== firstDueDate)
      return null
    date.setUTCDate(1)
    date.setUTCMonth(date.getUTCMonth() + (cycle === "annual" ? 12 : 1))
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
    date.setUTCDate(Math.min(first.getUTCDate(), lastDay))
    date.setUTCHours(3)
    return date.toISOString().slice(0, 19).replace("T", " ")
  }

  async function reconcilePayment(
    env: Env, eventId: string, eventType: string, subscriptionId: string, paymentId: string,
  ): Promise<boolean> {
    const owner = crypto.randomUUID()
    const lock = await env.DB.prepare(
      `INSERT INTO asaas_reconcile_locks(subscription_id,owner,locked_until)
       VALUES(?,?,datetime('now','+5 minutes'))
       ON CONFLICT(subscription_id) DO UPDATE SET owner=excluded.owner,locked_until=excluded.locked_until
       WHERE locked_until<=CURRENT_TIMESTAMP RETURNING owner`,
    ).bind(subscriptionId, owner).first<{ owner: string }>()
    if (!lock) return false

    try {
      const linked = await env.DB.prepare(
        `SELECT a.amount_cents amount,a.cycle,a.first_due_date firstDueDate FROM asaas_subscriptions s
         JOIN asaas_checkout_attempts a ON a.checkout_id=s.checkout_id
         WHERE s.subscription_id=? AND a.status='completed'`,
      ).bind(subscriptionId).first<{ amount: number; cycle: string; firstDueDate: string }>()
      if (!linked) return false
      const payment = await getAsaasPayment(env, paymentId)
      if (payment.id !== paymentId || payment.subscription !== subscriptionId ||
          payment.billingType !== "CREDIT_CARD" || typeof payment.dueDate !== "string" ||
          typeof payment.status !== "string" || typeof payment.value !== "number" ||
          !Number.isFinite(payment.value) || typeof payment.deleted !== "boolean")
        return false
      const original = payment.originalValue === null || payment.originalValue === undefined
        ? payment.value : payment.originalValue
      if (typeof original !== "number" || !Number.isFinite(original) ||
          Math.abs(original * 100 - linked.amount) > 0.000001)
        return false
      const through = paidThrough(payment.dueDate, linked.firstDueDate, linked.cycle)
      if (!through || payment.dueDate < linked.firstDueDate) return false

      const refunds = payment.refunds
      if (refunds !== undefined && refunds !== null && !Array.isArray(refunds)) return false
      const hasRefund = Array.isArray(refunds) && refunds.some((refund: unknown) =>
        !refund || typeof refund !== "object" || !("status" in refund) || refund.status !== "CANCELLED")
      const chargeback = payment.chargeback
      const hasChargeback = chargeback !== null && chargeback !== undefined &&
        (typeof chargeback !== "object" || !("status" in chargeback) || chargeback.status !== "REVERSED")
      const isPaid = !payment.deleted && !hasRefund && !hasChargeback &&
        (payment.status === "CONFIRMED" || payment.status === "RECEIVED")
      if ((eventType === "PAYMENT_CONFIRMED" || eventType === "PAYMENT_RECEIVED") &&
          ["PENDING", "AWAITING_RISK_ANALYSIS"].includes(payment.status))
        return false
      if ((eventType === "PAYMENT_REFUNDED" || eventType === "PAYMENT_PARTIALLY_REFUNDED" ||
           eventType === "PAYMENT_REFUND_IN_PROGRESS" || eventType === "PAYMENT_CHARGEBACK_REQUESTED" ||
           eventType === "PAYMENT_CHARGEBACK_DISPUTE" || eventType === "PAYMENT_AWAITING_CHARGEBACK_REVERSAL" ||
           eventType === "PAYMENT_DELETED") && isPaid)
        return false

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO asaas_payments(payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token)
           SELECT ?,?,?,?,?,?,? WHERE EXISTS (
             SELECT 1 FROM asaas_reconcile_locks WHERE subscription_id=? AND owner=? AND locked_until>CURRENT_TIMESTAMP
           )
           ON CONFLICT(payment_id) DO UPDATE SET due_date=excluded.due_date,amount_cents=excluded.amount_cents,
             paid=excluded.paid,paid_through=excluded.paid_through,sync_token=excluded.sync_token,updated_at=CURRENT_TIMESTAMP
           WHERE asaas_payments.subscription_id=excluded.subscription_id`,
        ).bind(paymentId, subscriptionId, payment.dueDate, linked.amount, isPaid ? 1 : 0, through, owner, subscriptionId, owner),
        env.DB.prepare(
          `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
           WHERE id=? AND status='pending' AND EXISTS (
             SELECT 1 FROM asaas_payments WHERE payment_id=? AND subscription_id=? AND sync_token=?
           )`,
        ).bind(eventId, paymentId, subscriptionId, owner),
      ])
      const processed = await env.DB.prepare(
        "SELECT 1 processed FROM asaas_events WHERE id=? AND status='processed'",
      ).bind(eventId).first<{ processed: number }>()
      return processed !== null
    } finally {
      await env.DB.prepare("DELETE FROM asaas_reconcile_locks WHERE subscription_id=? AND owner=?")
        .bind(subscriptionId, owner).run()
    }
  }

  const processed = await env.DB.prepare(
    "SELECT 1 processed FROM asaas_events WHERE id=? AND status='processed'",
  ).bind(eventId).first<{ processed: number }>()
  return processed !== null
}
