import { getAsaasPayment, getAsaasSubscription, isAsaasConfigured } from "./asaas"
import type { Env } from "./index"

const PAYMENT_EVENTS = [
  "PAYMENT_CREATED", "PAYMENT_UPDATED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED",
  "PAYMENT_OVERDUE", "PAYMENT_DELETED", "PAYMENT_RESTORED", "PAYMENT_REFUNDED",
  "PAYMENT_PARTIALLY_REFUNDED", "PAYMENT_REFUND_IN_PROGRESS", "PAYMENT_REFUND_DENIED",
  "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE",
  "PAYMENT_AWAITING_CHARGEBACK_REVERSAL", "PAYMENT_RECEIVED_IN_CASH_UNDONE",
  "PAYMENT_REFUND_DENIED",
]
const SUBSCRIPTION_EVENTS = [
  "SUBSCRIPTION_UPDATED",
  "SUBSCRIPTION_INACTIVATED",
  "SUBSCRIPTION_DELETED",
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
  if (!isAsaasConfigured(env))
    throw new Error("Conciliação Asaas indisponível.")

  const pending = await env.DB.prepare(
    `SELECT id FROM asaas_events
     WHERE status='pending' AND (
       event IN ('CHECKOUT_CREATED','CHECKOUT_PAID','SUBSCRIPTION_CREATED',${SUBSCRIPTION_EVENTS.map(() => "?").join(",")})
       OR event IN (${PAYMENT_EVENTS.map(() => "?").join(",")})
     )
       AND next_attempt_at<=CURRENT_TIMESTAMP
     ORDER BY next_attempt_at,received_at,id LIMIT 25`,
  ).bind(...SUBSCRIPTION_EVENTS, ...PAYMENT_EVENTS).all<{ id: string }>()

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
  if (!attempt) {
    const publicAttempt = await env.DB.prepare(
      `SELECT reference id,amount_cents amount,cycle FROM asaas_public_checkouts
       WHERE checkout_id=? AND status IN ('creating','ready','uncertain','completed')`,
    ).bind(checkoutId).first<Attempt>()
    if (!publicAttempt || subscription.cycle !== (publicAttempt.cycle === "annual" ? "YEARLY" : "MONTHLY") ||
        Math.abs(subscription.value * 100 - publicAttempt.amount) > 0.000001)
      return null
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO asaas_public_subscriptions(reference,subscription_id,checkout_id)
         SELECT reference,?,checkout_id FROM asaas_public_checkouts
         WHERE reference=? AND checkout_id=? AND amount_cents=? AND cycle=?
           AND status IN ('creating','ready','uncertain','completed')
           AND NOT EXISTS (SELECT 1 FROM asaas_billing_subscriptions WHERE subscription_id=? OR checkout_id=?)
         ON CONFLICT DO NOTHING`,
      ).bind(subscriptionId, publicAttempt.id, checkoutId, publicAttempt.amount, publicAttempt.cycle, subscriptionId, checkoutId),
      env.DB.prepare(
        `UPDATE asaas_public_checkouts SET status='completed',updated_at=CURRENT_TIMESTAMP
         WHERE reference=? AND checkout_id=? AND EXISTS (
           SELECT 1 FROM asaas_public_subscriptions
           WHERE reference=asaas_public_checkouts.reference AND checkout_id=? AND subscription_id=?
         )`,
      ).bind(publicAttempt.id, checkoutId, checkoutId, subscriptionId),
    ])
    const publicLinked = await env.DB.prepare(
      `SELECT 1 linked FROM asaas_public_subscriptions s JOIN asaas_public_checkouts a
         ON a.reference=s.reference AND a.checkout_id=s.checkout_id
       WHERE s.subscription_id=? AND s.checkout_id=? AND a.reference=? AND a.status='completed'`,
    ).bind(subscriptionId, checkoutId, publicAttempt.id).first<{ linked: number }>()
    return publicLinked ? checkoutId : null
  }
  if (subscription.cycle !== (attempt.cycle === "annual" ? "YEARLY" : "MONTHLY") ||
      Math.abs(subscription.value * 100 - attempt.amount) > 0.000001)
    return null

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO asaas_billing_subscriptions(organization_id,subscription_id,checkout_id,plan,cycle,current_amount_cents)
       SELECT organization_id,?,checkout_id,plan,cycle,amount_cents FROM asaas_checkout_attempts
       WHERE id=? AND checkout_id=? AND amount_cents=? AND cycle=?
         AND status IN ('creating','ready','uncertain','completed')
         AND NOT EXISTS (SELECT 1 FROM asaas_public_subscriptions WHERE subscription_id=? OR checkout_id=?)
         AND NOT EXISTS (SELECT 1 FROM asaas_billing_subscriptions
           WHERE organization_id=asaas_checkout_attempts.organization_id AND status='ACTIVE')
       ON CONFLICT DO NOTHING`,
    ).bind(subscriptionId, attempt.id, checkoutId, attempt.amount, attempt.cycle, subscriptionId, checkoutId),
    env.DB.prepare(
      `UPDATE asaas_checkout_attempts SET status='completed',updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND checkout_id=? AND EXISTS (
         SELECT 1 FROM asaas_billing_subscriptions
         WHERE organization_id=asaas_checkout_attempts.organization_id
           AND checkout_id=? AND subscription_id=?
       )`,
    ).bind(attempt.id, checkoutId, checkoutId, subscriptionId),
  ])
  const linked = await env.DB.prepare(
    `SELECT 1 linked FROM asaas_billing_subscriptions s JOIN asaas_checkout_attempts a
       ON a.organization_id=s.organization_id AND a.checkout_id=s.checkout_id
     WHERE s.subscription_id=? AND s.checkout_id=? AND a.id=? AND a.status='completed'`,
  ).bind(subscriptionId, checkoutId, attempt.id).first<{ linked: number }>()
  return linked ? checkoutId : null
}

export async function reconcileAsaasEvent(env: Env, eventId: string): Promise<boolean> {
  if (!isAsaasConfigured(env))
    throw new Error("Conciliação Asaas indisponível.")

  const event = await env.DB.prepare(
    `SELECT event,checkout_id checkoutId,checkout_reference checkoutReference,
      subscription_id subscriptionId,payment_id paymentId
     FROM asaas_events WHERE id=? AND status='pending'`,
  ).bind(eventId).first<PendingEvent>()
  if (!event) return false

  if ((event.event === "CHECKOUT_CREATED" || event.event === "CHECKOUT_PAID") && event.checkoutId) {
    if (event.checkoutReference) {
      await env.DB.batch([
        env.DB.prepare(
        `UPDATE asaas_checkout_attempts SET checkout_id=?,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND status IN ('creating','uncertain')
           AND (checkout_id IS NULL OR checkout_id=?)
           AND NOT EXISTS (SELECT 1 FROM asaas_public_checkouts WHERE checkout_id=? OR reference=?)`,
        ).bind(event.checkoutId, event.checkoutReference, event.checkoutId, event.checkoutId, event.checkoutReference),
        env.DB.prepare(
        `UPDATE asaas_public_checkouts SET checkout_id=?,updated_at=CURRENT_TIMESTAMP
         WHERE reference=? AND status IN ('creating','uncertain')
           AND (checkout_id IS NULL OR checkout_id=?)
           AND NOT EXISTS (SELECT 1 FROM asaas_checkout_attempts WHERE checkout_id=? OR id=?)`,
        ).bind(event.checkoutId, event.checkoutReference, event.checkoutId, event.checkoutId, event.checkoutReference),
      ])
    }
    if (event.checkoutReference) {
      await env.DB.prepare(
        `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
         WHERE id=? AND status='pending' AND EXISTS (
           SELECT 1 FROM asaas_checkout_attempts WHERE id=? AND checkout_id=?
           UNION ALL
           SELECT 1 FROM asaas_public_checkouts WHERE reference=? AND checkout_id=?
         )`,
      ).bind(eventId, event.checkoutReference, event.checkoutId,
        event.checkoutReference, event.checkoutId).run()
    } else {
      await env.DB.prepare(
        `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
         WHERE id=? AND status='pending' AND (
           EXISTS (SELECT 1 FROM asaas_checkout_attempts WHERE checkout_id=?)
           OR EXISTS (SELECT 1 FROM asaas_public_checkouts WHERE checkout_id=?)
         )`,
      ).bind(eventId, event.checkoutId, event.checkoutId).run()
    }
  } else if (event.event === "SUBSCRIPTION_CREATED" && event.subscriptionId) {
    const checkoutId = await linkAsaasSubscription(env, event.subscriptionId)
    if (!checkoutId) return false
    await env.DB.prepare(
      `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
       WHERE id=? AND status='pending' AND EXISTS (
         SELECT 1 FROM asaas_billing_subscriptions WHERE checkout_id=? AND subscription_id=?
         UNION ALL
         SELECT 1 FROM asaas_public_subscriptions WHERE checkout_id=? AND subscription_id=?
       )`,
    ).bind(eventId, checkoutId, event.subscriptionId, checkoutId, event.subscriptionId).run()
  } else if (PAYMENT_EVENTS.includes(event.event) && event.subscriptionId && event.paymentId) {
    const linked = await env.DB.prepare(
      `SELECT 1 linked FROM asaas_billing_subscriptions WHERE subscription_id=?
       UNION ALL SELECT 1 linked FROM asaas_public_subscriptions WHERE subscription_id=?`,
    ).bind(event.subscriptionId, event.subscriptionId).first<{ linked: number }>()
    if (!linked && !await linkAsaasSubscription(env, event.subscriptionId)) return false
    return reconcilePayment(env, eventId, event.event, event.subscriptionId, event.paymentId)
  } else if (SUBSCRIPTION_EVENTS.includes(event.event) && event.subscriptionId) {
    const linked = await env.DB.prepare(
      `SELECT 1 linked FROM asaas_billing_subscriptions WHERE subscription_id=?
       UNION ALL SELECT 1 linked FROM asaas_public_subscriptions WHERE subscription_id=?`,
    ).bind(event.subscriptionId, event.subscriptionId).first<{ linked: number }>()
    if (!linked && !await linkAsaasSubscription(env, event.subscriptionId)) return false

    if (event.event === "SUBSCRIPTION_DELETED") {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE asaas_billing_subscriptions SET status='DELETED',canceled_at=COALESCE(canceled_at,CURRENT_TIMESTAMP)
           WHERE subscription_id=?`,
        ).bind(event.subscriptionId),
        env.DB.prepare(
          `UPDATE asaas_public_subscriptions SET status='DELETED',canceled_at=COALESCE(canceled_at,CURRENT_TIMESTAMP)
           WHERE subscription_id=?`,
        ).bind(event.subscriptionId),
        env.DB.prepare(
          `UPDATE asaas_checkout_attempts SET status='canceled',updated_at=CURRENT_TIMESTAMP
           WHERE checkout_id=(SELECT checkout_id FROM asaas_billing_subscriptions WHERE subscription_id=?)`,
        ).bind(event.subscriptionId),
      ])
    } else {
      const subscription = await getAsaasSubscription(env, event.subscriptionId)
      if (subscription.id !== event.subscriptionId ||
          (subscription.status !== "ACTIVE" && subscription.status !== "INACTIVE"))
        return false
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE asaas_billing_subscriptions SET status=? WHERE subscription_id=? AND status<>'DELETED'",
        ).bind(subscription.status, event.subscriptionId),
        env.DB.prepare(
          "UPDATE asaas_public_subscriptions SET status=? WHERE subscription_id=? AND status<>'DELETED'",
        ).bind(subscription.status, event.subscriptionId),
      ])
    }

    await env.DB.prepare(
      `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
       WHERE id=? AND status='pending'`,
    ).bind(eventId).run()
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
        `SELECT COALESCE(s.current_amount_cents,a.amount_cents) amount,a.amount_cents originalAmount,
           a.cycle,a.first_due_date firstDueDate,'account' ownerType,s.organization_id organizationId
         FROM asaas_billing_subscriptions s
         JOIN asaas_checkout_attempts a ON a.checkout_id=s.checkout_id
         WHERE s.subscription_id=? AND a.status IN ('completed','canceled')
         UNION ALL
         SELECT a.amount_cents amount,a.amount_cents originalAmount,a.cycle,a.first_due_date firstDueDate,'public' ownerType,NULL organizationId
         FROM asaas_public_subscriptions s JOIN asaas_public_checkouts a ON a.reference=s.reference
         WHERE s.subscription_id=? AND a.status='completed'`,
      ).bind(subscriptionId, subscriptionId).first<{
        amount: number
        originalAmount: number
        cycle: string
        firstDueDate: string
        ownerType: "account" | "public"
        organizationId: string | null
      }>()
      if (!linked) return false
      const payment = await getAsaasPayment(env, paymentId)
      if (payment.id !== paymentId || payment.subscription !== subscriptionId ||
          payment.billingType !== "CREDIT_CARD" || typeof payment.dueDate !== "string" ||
          typeof payment.status !== "string" || typeof payment.value !== "number" ||
          !Number.isFinite(payment.value) || typeof payment.deleted !== "boolean")
        return false
      const original = payment.originalValue === null || payment.originalValue === undefined
        ? payment.value : payment.originalValue
      if (typeof original !== "number" || !Number.isFinite(original))
        return false
      const originalCents = Math.round(original * 100)
      let acceptedAmount = originalCents === linked.amount
      if (!acceptedAmount && linked.ownerType === "account" && linked.organizationId &&
          typeof payment.dateCreated === "string" && /^\d{4}-\d{2}-\d{2}/.test(payment.dateCreated)) {
        const earlierGeneratedPayment = await env.DB.prepare(
          `SELECT 1 valid FROM asaas_plan_changes
           WHERE organization_id=? AND status='completed' AND from_amount_cents=?
             AND ?<=created_at LIMIT 1`,
        ).bind(linked.organizationId, originalCents, payment.dateCreated).first<{ valid: number }>()
        acceptedAmount = earlierGeneratedPayment !== null
      }
      if (!acceptedAmount) return false
      const actualThrough = paidThrough(payment.dueDate, linked.firstDueDate, linked.cycle)
      const periodDueDate = payment.dueDate < linked.firstDueDate &&
        payment.originalDueDate === linked.firstDueDate
        ? linked.firstDueDate : payment.dueDate
      const through = paidThrough(periodDueDate, linked.firstDueDate, linked.cycle)
      if (!actualThrough || !through || periodDueDate < linked.firstDueDate) return false

      const refunds = payment.refunds
      if (refunds !== undefined && refunds !== null && !Array.isArray(refunds)) return false
      const refundedCents = Array.isArray(refunds) ? refunds.reduce((total: number, refund: unknown) => {
        if (!refund || typeof refund !== "object" || !("status" in refund) ||
            !("value" in refund) || refund.status !== "DONE" ||
            typeof refund.value !== "number" || !Number.isFinite(refund.value))
          return total
        return total + Math.round(refund.value * 100)
      }, 0) : 0
      const fullyRefunded = payment.status === "REFUNDED" || refundedCents >= originalCents
      const chargeback = payment.chargeback
      const chargebackStatus = chargeback && typeof chargeback === "object" &&
        "status" in chargeback && typeof chargeback.status === "string"
        ? chargeback.status : null
      const hasChargeback = chargeback !== null && chargeback !== undefined &&
        chargebackStatus !== "REVERSED"
      const paymentsTable = linked.ownerType === "public" ? "asaas_public_payments" : "asaas_billing_payments"
      const previous = await env.DB.prepare(
        `SELECT paid FROM ${paymentsTable} WHERE payment_id=? AND subscription_id=?`,
      ).bind(paymentId, subscriptionId).first<{ paid: number }>()
      const isPaid = !payment.deleted && !fullyRefunded && !hasChargeback &&
        (payment.status === "CONFIRMED" || payment.status === "RECEIVED" ||
          (payment.status === "REFUND_IN_PROGRESS" && previous?.paid === 1))
      if ((eventType === "PAYMENT_CONFIRMED" || eventType === "PAYMENT_RECEIVED") &&
          ["PENDING", "AWAITING_RISK_ANALYSIS"].includes(payment.status))
        return false
      if (((eventType === "PAYMENT_REFUNDED" && !fullyRefunded) ||
           ((eventType === "PAYMENT_CHARGEBACK_REQUESTED" ||
             eventType === "PAYMENT_CHARGEBACK_DISPUTE") && chargebackStatus !== "REVERSED") ||
           eventType === "PAYMENT_DELETED" || eventType === "PAYMENT_RECEIVED_IN_CASH_UNDONE") && isPaid)
        return false

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO ${paymentsTable}
             (payment_id,subscription_id,due_date,amount_cents,paid,paid_through,provider_status,chargeback_status,sync_token)
           SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (
             SELECT 1 FROM asaas_reconcile_locks WHERE subscription_id=? AND owner=? AND locked_until>CURRENT_TIMESTAMP
           )
           ON CONFLICT(payment_id) DO UPDATE SET due_date=excluded.due_date,amount_cents=excluded.amount_cents,
             paid=excluded.paid,paid_through=excluded.paid_through,provider_status=excluded.provider_status,
             chargeback_status=excluded.chargeback_status,sync_token=excluded.sync_token,updated_at=CURRENT_TIMESTAMP
           WHERE ${paymentsTable}.subscription_id=excluded.subscription_id`,
        ).bind(paymentId, subscriptionId, payment.dueDate, originalCents, isPaid ? 1 : 0, through,
          payment.status, chargebackStatus, owner, subscriptionId, owner),
        env.DB.prepare(
          `UPDATE asaas_events SET status='processed',processed_at=CURRENT_TIMESTAMP
           WHERE id=? AND status='pending' AND EXISTS (
             SELECT 1 FROM ${paymentsTable} WHERE payment_id=? AND subscription_id=? AND sync_token=?
           )`,
        ).bind(eventId, paymentId, subscriptionId, owner),
        ...(linked.ownerType === "account" && fullyRefunded
          ? [env.DB.prepare(
            `UPDATE asaas_refund_attempts SET status='completed',updated_at=CURRENT_TIMESTAMP
             WHERE payment_id=? AND status IN ('creating','uncertain','requested')`,
          ).bind(paymentId)]
          : []),
        ...(linked.ownerType === "account" && eventType === "PAYMENT_REFUND_DENIED"
          ? [env.DB.prepare(
            `UPDATE asaas_refund_attempts SET status='failed',updated_at=CURRENT_TIMESTAMP
             WHERE payment_id=? AND status IN ('creating','uncertain','requested')`,
          ).bind(paymentId)]
          : []),
        ...(linked.ownerType === "account" && eventType === "PAYMENT_REFUND_IN_PROGRESS"
          ? [env.DB.prepare(
            `UPDATE asaas_refund_attempts SET status='requested',updated_at=CURRENT_TIMESTAMP
             WHERE payment_id=? AND status IN ('creating','uncertain')`,
          ).bind(paymentId)]
          : []),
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
