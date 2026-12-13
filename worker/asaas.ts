import { ANNUAL_MONTHS_CHARGED, isAsaasEnvironment, PLAN_PRICES, type Cycle } from "./billing"

export type AsaasConfig = {
  ASAAS_ENVIRONMENT?: string
  ASAAS_API_KEY?: string
}

export const ASAAS_CHECKOUT_MINUTES = 60

export const isAsaasConfigured = (env: AsaasConfig) =>
  isAsaasEnvironment(env) && Boolean(env.ASAAS_API_KEY)

function configuration(env: AsaasConfig): { apiUrl: string; checkoutHost: string; apiKey: string } {
  const apiKey = env.ASAAS_API_KEY
  if (!isAsaasConfigured(env) || !apiKey)
    throw new Error("Asaas não configurado.")

  return {
    apiUrl: env.ASAAS_ENVIRONMENT === "sandbox" ? "https://api-sandbox.asaas.com/v3" : "https://api.asaas.com/v3",
    checkoutHost: env.ASAAS_ENVIRONMENT === "sandbox" ? "sandbox.asaas.com" : "asaas.com",
    apiKey,
  }
}

export class AsaasRequestError extends Error {
  constructor(
    public readonly status: number | null,
    public readonly outcomeUncertain: boolean,
  ) {
    super(status === null ? "Falha de comunicação com o Asaas." : `Asaas retornou HTTP ${status}.`)
  }
}

async function asaasRequest(env: AsaasConfig, path: string, method: "GET" | "POST" | "PUT" | "DELETE", body?: unknown): Promise<unknown> {
  const { apiUrl, apiKey } = configuration(env)
  let response: Response
  try {
    response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        access_token: apiKey,
        "content-type": "application/json",
        "User-Agent": "AVFlowCRM/1.0",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    throw new AsaasRequestError(null, method !== "GET")
  }
  if (!response.ok)
    throw new AsaasRequestError(response.status, method !== "GET" && (response.status >= 500 || response.status === 408 || response.status === 429))
  try {
    return await response.json()
  } catch {
    throw new AsaasRequestError(response.status, method !== "GET")
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Resposta inválida do Asaas.")
  return value as Record<string, unknown>
}

export async function createAsaasCheckout(
  env: AsaasConfig,
  input: { reference: string; plan: string; cycle: Cycle; firstDueDate: string; returnUrl: string },
): Promise<{ id: string; url: string }> {
  const plan = Object.prototype.hasOwnProperty.call(PLAN_PRICES, input.plan) ? PLAN_PRICES[input.plan] : undefined
  const due = new Date(`${input.firstDueDate}T00:00:00.000Z`)
  if (!plan || !input.reference || !["monthly", "annual"].includes(input.cycle) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.firstDueDate) ||
      Number.isNaN(due.getTime()) || due.toISOString().slice(0, 10) !== input.firstDueDate)
    throw new Error("Dados inválidos para checkout Asaas.")
  const callback = new URL(input.returnUrl)
  if (callback.protocol !== "https:") throw new Error("URL de retorno inválida.")
  const raw = await asaasRequest(env, "/checkouts", "POST", {
    billingTypes: ["CREDIT_CARD"],
    chargeTypes: ["RECURRENT"],
    minutesToExpire: ASAAS_CHECKOUT_MINUTES,
    externalReference: input.reference,
    callback: {
      successUrl: callback.href,
      cancelUrl: callback.href,
      expiredUrl: callback.href,
    },
    items: [{
      name: `AV Flow ${plan.name}`,
      description: `Assinatura ${input.cycle === "annual" ? "anual" : "mensal"}`,
      quantity: 1,
      value: (plan.cents * (input.cycle === "annual" ? ANNUAL_MONTHS_CHARGED : 1)) / 100,
    }],
    subscription: {
      cycle: input.cycle === "annual" ? "YEARLY" : "MONTHLY",
      nextDueDate: input.firstDueDate,
    },
  })
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new AsaasRequestError(200, true)
  const result = object(raw)

  if (typeof result.id !== "string" || !result.id || typeof result.link !== "string")
    throw new AsaasRequestError(200, true)
  let url: URL
  try {
    url = new URL(result.link)
  } catch {
    throw new AsaasRequestError(200, true)
  }
  const { checkoutHost } = configuration(env)
  if (url.protocol !== "https:" || (url.hostname !== checkoutHost && !(checkoutHost === "asaas.com" && url.hostname === "www.asaas.com")))
    throw new AsaasRequestError(200, true)
  return { id: result.id, url: url.href }
}

export async function getAsaasSubscription(env: AsaasConfig, subscriptionId: string): Promise<Record<string, unknown>> {
  return object(await asaasRequest(env, `/subscriptions/${encodeURIComponent(subscriptionId)}`, "GET"))
}

export async function updateAsaasSubscription(
  env: AsaasConfig,
  subscriptionId: string,
  body: { value: number; description: string; updatePendingPayments: false },
): Promise<Record<string, unknown>> {
  return object(await asaasRequest(env, `/subscriptions/${encodeURIComponent(subscriptionId)}`, "PUT", body))
}

export async function deleteAsaasSubscription(
  env: AsaasConfig,
  subscriptionId: string,
): Promise<Record<string, unknown>> {
  return object(await asaasRequest(
    env,
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    "DELETE",
  ))
}

export async function refundAsaasPayment(
  env: AsaasConfig,
  paymentId: string,
): Promise<Record<string, unknown>> {
  return object(await asaasRequest(
    env,
    `/payments/${encodeURIComponent(paymentId)}/refund`,
    "POST",
  ))
}

export async function listAsaasWebhooks(env: AsaasConfig): Promise<Record<string, unknown>[]> {
  const raw = object(await asaasRequest(env, "/webhooks", "GET"))
  if (!Array.isArray(raw.data)) throw new Error("Resposta inválida ao consultar webhooks Asaas.")
  return raw.data.map(object)
}

export async function saveAsaasWebhook(
  env: AsaasConfig,
  webhookId: string | null,
  body: {
    name: string
    url: string
    email: string
    interrupted: false
    enabled: true
    authToken: string
    apiVersion: 3
    sendType: "SEQUENTIALLY"
    events: string[]
  },
): Promise<Record<string, unknown>> {
  return object(await asaasRequest(
    env,
    webhookId ? `/webhooks/${encodeURIComponent(webhookId)}` : "/webhooks",
    webhookId ? "PUT" : "POST",
    body,
  ))
}

export async function getAsaasPayment(env: AsaasConfig, paymentId: string): Promise<Record<string, unknown>> {
  return object(await asaasRequest(env, `/payments/${encodeURIComponent(paymentId)}`, "GET"))
}
