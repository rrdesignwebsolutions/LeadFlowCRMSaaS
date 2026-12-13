import { constantTimeEqual } from "./index"
import { isAsaasConfigured } from "./asaas"
import type { Env } from "./index"

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function identifier(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null
}

export async function receiveAsaasWebhook(request: Request, env: Env): Promise<Response> {
  if (!isAsaasConfigured(env) || !env.ASAAS_WEBHOOK_TOKEN ||
      env.ASAAS_WEBHOOK_TOKEN.length < 32)
    return json({ error: "Webhook Asaas indisponível." }, 503)

  const token = request.headers.get("asaas-access-token") ?? ""
  if (!constantTimeEqual(token, env.ASAAS_WEBHOOK_TOKEN))
    return json({ error: "Não autorizado." }, 401)

  const length = Number(request.headers.get("content-length") ?? 0)
  if (length > 65536) return json({ error: "Evento muito grande." }, 413)

  const raw = await request.text()
  if (new TextEncoder().encode(raw).byteLength > 65536)
    return json({ error: "Evento muito grande." }, 413)

  let payload: Record<string, unknown> | null
  try {
    payload = object(JSON.parse(raw))
  } catch {
    return json({ error: "Evento inválido." }, 400)
  }
  const id = identifier(payload?.id)
  const event = identifier(payload?.event)
  if (!id || !event || !/^[A-Z][A-Z0-9_]*$/.test(event))
    return json({ error: "Evento inválido." }, 400)

  const checkout = object(payload?.checkout)
  const subscription = object(payload?.subscription)
  const payment = object(payload?.payment)
  await env.DB.prepare(
    `INSERT INTO asaas_events(id,event,checkout_id,checkout_reference,subscription_id,payment_id)
     VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
  ).bind(
    id,
    event,
    identifier(checkout?.id) ?? identifier(subscription?.checkoutSession) ?? identifier(payment?.checkoutSession),
    identifier(checkout?.externalReference),
    identifier(subscription?.id) ?? identifier(payment?.subscription),
    identifier(payment?.id),
  ).run()
  return json({ received: true })
}
