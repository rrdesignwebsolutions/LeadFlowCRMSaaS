import type { Env } from "./index"

export const FINANCING_BUTTON_PREFIX = "finance_"

export async function createFinancingOffer(
  env: Env, organizationId: string, conversationId: string, inboundExternalId: string, priority: boolean,
) {
  const id = FINANCING_BUTTON_PREFIX + crypto.randomUUID()
  await env.DB.prepare(
    `INSERT OR IGNORE INTO financing_offers(id,organization_id,conversation_id,inbound_external_id,priority_eligible)
     VALUES(?,?,?,?,?)`,
  ).bind(id, organizationId, conversationId, inboundExternalId, priority ? 1 : 0).run()
  const offer = await env.DB.prepare(
    `SELECT id FROM financing_offers WHERE organization_id=? AND conversation_id=? AND inbound_external_id=?`,
  ).bind(organizationId, conversationId, inboundExternalId).first<{ id: string }>()
  if (!offer) throw new Error("Não foi possível registrar a opção de simulação.")
  return offer.id
}

export async function registerFinancingRequest(
  env: Env, organizationId: string, conversationId: string, inboundExternalId: string,
) {
  const message = await env.DB.prepare(
    `SELECT context_json contextJson FROM messages
     WHERE organization_id=? AND conversation_id=? AND external_id=? AND direction='inbound' AND type='interactive'`,
  ).bind(organizationId, conversationId, inboundExternalId).first<{ contextJson: string | null }>()
  if (!message?.contextJson) return false
  let context: unknown
  try {
    context = JSON.parse(message.contextJson)
  } catch {
    console.warn("financing_request_invalid_context", { organizationId, conversationId })
    return false
  }
  if (!context || typeof context !== "object" || !("interactive_reply_id" in context) ||
      typeof context.interactive_reply_id !== "string" ||
      !context.interactive_reply_id.startsWith(FINANCING_BUTTON_PREFIX)) return false
  const offerId = context.interactive_reply_id
  const offer = await env.DB.prepare(
    `SELECT priority_eligible priority FROM financing_offers
     WHERE id=? AND organization_id=? AND conversation_id=?`,
  ).bind(offerId, organizationId, conversationId).first<{ priority: number }>()
  if (!offer) throw new Error("Opção de simulação não reconhecida para esta conversa.")
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO financing_requests(offer_id,organization_id,conversation_id,inbound_external_id,priority)
       SELECT ?,?,?,?,CASE WHEN ?=1 AND l.status='hot' AND l.financial_pending=0 THEN 1 ELSE 0 END
       FROM conversations c JOIN leads l ON l.organization_id=c.organization_id AND l.contact_id=c.contact_id
       WHERE c.organization_id=? AND c.id=?`,
    ).bind(offerId, organizationId, conversationId, inboundExternalId, offer.priority, organizationId, conversationId),
    env.DB.prepare(
      `UPDATE conversations SET human_requested_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       priority=CASE WHEN (SELECT priority FROM financing_requests WHERE offer_id=?)=1 THEN 1 ELSE priority END,
       updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND id=? AND changes()>0 AND EXISTS
         (SELECT 1 FROM financing_requests WHERE offer_id=? AND inbound_external_id=?)`,
    ).bind(offerId, organizationId, conversationId, offerId, inboundExternalId),
    env.DB.prepare(
      `UPDATE leads SET next_action='Pedido de simulação de financiamento',updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND contact_id=(SELECT contact_id FROM conversations WHERE id=? AND organization_id=?) AND changes()>0
         AND EXISTS (SELECT 1 FROM financing_requests WHERE offer_id=? AND inbound_external_id=?)`,
    ).bind(organizationId, conversationId, organizationId, offerId, inboundExternalId),
  ])
  const saved = await env.DB.prepare(
    "SELECT 1 FROM financing_requests WHERE offer_id=? AND organization_id=? AND conversation_id=?",
  ).bind(offerId, organizationId, conversationId).first()
  if (!saved) throw new Error("Não foi possível registrar o pedido de simulação.")
  return true
}
