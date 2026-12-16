import type { Env } from "./index"

const RESEND_URL = "https://api.resend.com/emails"

export const TRIAL_DAYS = 7

export const ANNUAL_MONTHS_CHARGED = 10

export type Cycle = "monthly" | "annual"

export const PLAN_PRICES: Record<string, { name: string; cents: number }> = {
  essencial: { name: "Essencial", cents: 11900 },
  pro: { name: "Pro", cents: 21900 },
  scale: { name: "Scale", cents: 35900 },
}

export const isAsaasEnvironment = (env: { ASAAS_ENVIRONMENT?: string }) =>
  env.ASAAS_ENVIRONMENT === "sandbox" || env.ASAAS_ENVIRONMENT === "production"

export type Subscription = {
  status: "trialing" | "active" | "expired"
  plan: string
  endsAt: string | null
  daysLeft: number
  features: { catalog: boolean; channels: boolean; whatsapp: boolean; leadClassification: boolean }
  seatLimit: number
  overSeatLimit: boolean
}

export function planEntitlements(
  status: Subscription["status"],
  plan: string,
  restrictedTrial: boolean,
  exempt = false,
) {
  const full = exempt || (status === "trialing" && !restrictedTrial)
  const valid = status !== "expired" || exempt
  return {
    features: {
      catalog: valid && (full || plan === "pro" || plan === "scale"),
      channels: valid && (full || plan === "scale"),
      whatsapp: valid && (full || plan === "pro" || plan === "scale"),
      leadClassification: valid && (full || plan === "pro" || plan === "scale"),
    },
    seatLimit: full || (valid && plan === "scale") ? 5 : 3,
  }
}

export async function subscriptionFor(
  env: Env,
  organizationId: string,
): Promise<Subscription> {
  const row = await env.DB.prepare(
    `SELECT s.status, s.plan, s.period_ends_at endsAt, s.trial_plan_restricted restrictedTrial,
        (SELECT COUNT(*) FROM organization_members WHERE organization_id=s.organization_id AND status='active') activeMembers,
        COALESCE(s.period_ends_at > CURRENT_TIMESTAMP, 0) valid,
        COALESCE(CAST(julianday(s.period_ends_at) - julianday('now') AS REAL), 0) days,
        EXISTS(SELECT 1 FROM organization_members m JOIN users u ON u.id = m.user_id
               WHERE m.organization_id = s.organization_id AND u.platform_role = 'superadmin') exempt
     FROM subscriptions s WHERE s.organization_id = ?`,
  )
    .bind(organizationId)
    .first<{
      status: string
      plan: string
      endsAt: string | null
      valid: number
      days: number
      exempt: number
      restrictedTrial: number
      activeMembers: number
    }>()

  if (!row)
    return {
      status: "expired",
      plan: "starter",
      endsAt: null,
      daysLeft: 0,
      overSeatLimit: false,
      ...planEntitlements("expired", "starter", false),
    }

  let status: Subscription["status"] = row.exempt
    ? "active"
    : !row.valid
      ? "expired"
      : row.status === "active"
        ? "active"
        : row.status === "trialing"
          ? "trialing"
          : "expired"
  let plan = row.plan
  let endsAt = row.endsAt
  let days = row.days

  if (
    status === "expired" &&
    !row.exempt &&
    env.ASAAS_ACCOUNT_CHECKOUT_ENABLED === "true" &&
    isAsaasEnvironment(env)
  ) {
    const paid = await env.DB.prepare(
      `SELECT s.plan,p.paid_through endsAt,
         CAST(julianday(p.paid_through)-julianday('now') AS REAL) days
       FROM asaas_billing_subscriptions s
       JOIN asaas_billing_payments p ON p.subscription_id=s.subscription_id
       WHERE s.organization_id=? AND p.paid=1 AND p.paid_through>CURRENT_TIMESTAMP
         AND NOT EXISTS (
           SELECT 1 FROM asaas_events e WHERE e.payment_id=p.payment_id AND e.status='pending'
             AND e.event IN ('PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED',
               'PAYMENT_CHARGEBACK_REQUESTED','PAYMENT_CHARGEBACK_DISPUTE',
               'PAYMENT_AWAITING_CHARGEBACK_REVERSAL','PAYMENT_DELETED',
               'PAYMENT_RECEIVED_IN_CASH_UNDONE')
         )
       ORDER BY p.paid_through DESC LIMIT 1`,
    )
      .bind(organizationId)
      .first<{ plan: string | null; endsAt: string; days: number }>()

    if (paid?.plan && Object.prototype.hasOwnProperty.call(PLAN_PRICES, paid.plan)) {
      status = "active"
      plan = paid.plan
      endsAt = paid.endsAt
      days = paid.days
    }
  }

  const entitlements = planEntitlements(status, plan, row.restrictedTrial === 1, !!row.exempt)
  return {
    status,
    plan,
    endsAt,
    daysLeft: row.exempt ? 9999 : status === "expired" ? 0 : Math.max(1, Math.ceil(days)),
    ...entitlements,
    overSeatLimit: !row.exempt && row.activeMembers > entitlements.seatLimit,
  }
}

export const hasAccess = async (env: Env, organizationId: string) =>
  (await subscriptionFor(env, organizationId)).status !== "expired"

export const canUseChannels = async (env: Env, organizationId: string) => {
  const subscription = await subscriptionFor(env, organizationId)
  return !subscription.overSeatLimit && subscription.features.channels
}

export const canUseLeadClassification = async (env: Env, organizationId: string) => {
  const subscription = await subscriptionFor(env, organizationId)
  return !subscription.overSeatLimit && subscription.features.leadClassification
}

export const canUseWhatsApp = async (env: Env, organizationId: string) => {
  const subscription = await subscriptionFor(env, organizationId)
  return !subscription.overSeatLimit && subscription.features.whatsapp
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  )

async function sendEmail(env: Env, to: string, subject: string, html: string, text: string) {
  const response = await fetch(RESEND_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, html, text }),
  })

  if (!response.ok) console.error("billing_email_failed", response.status)
  return response.ok
}

type Candidate = {
  organizationId: string
  status: string
  stage: number
  expired: number
  expiredDays: number
  soon: number
}

const messages = (trial: boolean, stage: 1 | 2 | 3) => {
  const what = trial ? "teste grátis" : "assinatura"

  if (stage === 1)
    return {
      subject: `Seu ${what} do AV Flow CRM termina em breve`,
      lead: `Seu ${what} termina em menos de 2 dias. Assine um plano para continuar usando o AV Flow CRM sem interrupção.`,
    }

  if (stage === 2)
    return {
      subject: `Seu acesso ao AV Flow CRM foi suspenso`,
      lead: `Seu ${what} terminou e o acesso foi suspenso. Seus dados estão guardados: assine um plano para voltar de onde parou.`,
    }

  return {
    subject: "Seus dados do AV Flow CRM ainda estão esperando por você",
    lead: "Faz alguns dias que seu acesso foi suspenso. Assine um plano para recuperar o acesso imediatamente, com todos os seus leads e conversas.",
  }
}

export async function sendBillingReminders(env: Env) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return { sent: 0 }

  const protectAsaas =
    env.ASAAS_ACCOUNT_CHECKOUT_ENABLED === "true" && isAsaasEnvironment(env)
  const rows = await env.DB.prepare(
    `SELECT s.organization_id organizationId, s.status, s.reminder_stage stage,
        (s.period_ends_at <= CURRENT_TIMESTAMP) expired,
        (s.period_ends_at <= datetime('now', '-3 days')) expiredDays,
        (s.period_ends_at <= datetime('now', '+2 days')) soon
     FROM subscriptions s
     WHERE s.reminder_stage < 3 AND s.period_ends_at IS NOT NULL
       AND s.period_ends_at <= datetime('now', '+2 days')
       AND NOT EXISTS(SELECT 1 FROM organization_members m JOIN users u ON u.id = m.user_id
                      WHERE m.organization_id = s.organization_id AND u.platform_role = 'superadmin')
       ${protectAsaas ? `AND NOT EXISTS (
         SELECT 1 FROM asaas_billing_subscriptions a WHERE a.organization_id=s.organization_id
           AND a.status IN ('ACTIVE','INACTIVE')
       )
       AND NOT EXISTS (SELECT 1 FROM asaas_checkout_attempts a WHERE a.organization_id=s.organization_id
                       AND a.status IN ('creating','ready','uncertain','completed'))` : ""}`,
  ).all<Candidate>()

  let sent = 0

  for (const row of rows.results) {
    const next: 1 | 2 | 3 | 0 =
      row.expiredDays && row.stage < 3
        ? 3
        : row.expired && row.stage < 2
          ? 2
          : row.soon && !row.expired && row.stage < 1
            ? 1
            : 0

    if (!next) continue

    const admins = await env.DB.prepare(
      `SELECT u.email, u.name FROM organization_members m JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = ? AND m.role = 'admin' AND m.status = 'active' AND u.email_verified_at IS NOT NULL`,
    )
      .bind(row.organizationId)
      .all<{ email: string; name: string }>()

    const { subject, lead } = messages(row.status === "trialing", next)
    let delivered = false

    for (const admin of admins.results) {
      const ok = await sendEmail(
        env,
        admin.email,
        subject,
        `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#1f2933">
          <h2>Olá, ${escapeHtml(admin.name)}!</h2>
          <p>${lead}</p>
          <p><a href="${env.APP_ORIGIN}/" style="display:inline-block;background:#0d8a57;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Escolher meu plano</a></p>
        </div>`,
        `Olá, ${admin.name}! ${lead} Escolha seu plano: ${env.APP_ORIGIN}/`,
      )
      delivered ||= ok
    }

    if (delivered) {
      sent++
      await env.DB.prepare("UPDATE subscriptions SET reminder_stage=? WHERE organization_id=?")
        .bind(next, row.organizationId)
        .run()
    }
  }

  return { sent }
}
