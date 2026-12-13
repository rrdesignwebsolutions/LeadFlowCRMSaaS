import { listAsaasWebhooks, saveAsaasWebhook } from "./asaas"
import { isAsaasConfigured } from "./asaas"
import type { Env } from "./index"

export async function ensureAsaasWebhook(env: Env): Promise<void> {
  if (!isAsaasConfigured(env) || env.ASAAS_ACCOUNT_CHECKOUT_ENABLED !== "true" ||
      !env.ASAAS_WEBHOOK_TOKEN ||
      env.ASAAS_WEBHOOK_TOKEN.length < 32 || env.ASAAS_WEBHOOK_TOKEN.length > 255)
    throw new Error("Configuração do webhook Asaas incompleta.")
  if (!env.SUPPORT_EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.SUPPORT_EMAIL))
    throw new Error("E-mail de notificação do webhook não configurado.")

  const url = new URL("/api/billing/webhook/asaas", env.APP_ORIGIN).href
  const events = [
    "CHECKOUT_CREATED",
    "CHECKOUT_PAID",
    "SUBSCRIPTION_CREATED",
    "SUBSCRIPTION_UPDATED",
    "SUBSCRIPTION_INACTIVATED",
    "SUBSCRIPTION_DELETED",
    "PAYMENT_CREATED",
    "PAYMENT_UPDATED",
    "PAYMENT_CONFIRMED",
    "PAYMENT_RECEIVED",
    "PAYMENT_OVERDUE",
    "PAYMENT_DELETED",
    "PAYMENT_RESTORED",
    "PAYMENT_REFUNDED",
    "PAYMENT_PARTIALLY_REFUNDED",
    "PAYMENT_REFUND_IN_PROGRESS",
    "PAYMENT_REFUND_DENIED",
    "PAYMENT_CHARGEBACK_REQUESTED",
    "PAYMENT_CHARGEBACK_DISPUTE",
    "PAYMENT_AWAITING_CHARGEBACK_REVERSAL",
    "PAYMENT_RECEIVED_IN_CASH_UNDONE",
  ]
  const existing = (await listAsaasWebhooks(env)).filter((webhook) => webhook.url === url)
  if (existing.length > 1)
    throw new Error("Há mais de um webhook Asaas para esse endpoint; revise no painel Asaas.")
  const id = existing[0]?.id
  if (existing.length && (typeof id !== "string" || !id))
    throw new Error("O webhook Asaas existente não tem identificador válido.")

  const saved = await saveAsaasWebhook(env, typeof id === "string" ? id : null, {
    name: env.ASAAS_ENVIRONMENT === "sandbox" ? "AV Flow CRM - Sandbox" : "AV Flow CRM - Produção",
    url,
    email: env.SUPPORT_EMAIL,
    interrupted: false,
    enabled: true,
    authToken: env.ASAAS_WEBHOOK_TOKEN,
    apiVersion: 3,
    sendType: "SEQUENTIALLY",
    events,
  })
  if (typeof saved.id !== "string" || !saved.id || saved.url !== url || saved.enabled !== true)
    throw new Error("O Asaas não confirmou a configuração do webhook.")
}
