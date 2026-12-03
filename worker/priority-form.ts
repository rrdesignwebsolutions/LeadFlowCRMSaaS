import type { Env } from "./index"
import { hasManualLeadStatusOverride } from "./lead-status"

const normalize = (text: string) =>
  text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()

export function parsePriorityForm(text: string) {
  const fields = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([^:]{1,80})\s*:\s*(.*?)\s*$/)
    if (!match) continue
    const key = normalize(match[1]!).replace(/\s+/g, " ")
    if (fields.has(key)) return null
    fields.set(key, match[2]!.trim())
  }
  const name = fields.get("nome") ?? ""
  const phone = fields.get("telefone") ?? ""
  const model = fields.get("modelo de interesse") ?? ""
  const payment = normalize(fields.get("forma de pagamento") ?? "")
  const cleanName = normalize(fields.get("nome limpo (autodeclarado)") ?? "")
  const score = normalize(fields.get("bom score (autodeclarado)") ?? "")
  const timeline = normalize(fields.get("prazo de compra") ?? "").replace(/[.!]+$/, "")
  if (!name || phone.replace(/\D/g, "").length < 10 || !model ||
      payment !== "financiamento" || cleanName !== "sim" || score !== "sim" ||
      timeline !== "o quanto antes") return null
  return { model: model.slice(0, 160), timeline: "O quanto antes" }
}

export async function applyPriorityForm(
  env: Env,
  organizationId: string,
  conversationId: string,
  inboundExternalId: string,
) {
  const row = await env.DB.prepare(
    `SELECT m.body, l.id leadId FROM messages m
     JOIN priority_form_settings s ON s.organization_id=m.organization_id AND s.enabled=1
     JOIN conversations c ON c.id=m.conversation_id AND c.organization_id=m.organization_id
     JOIN leads l ON l.contact_id=c.contact_id AND l.organization_id=c.organization_id
     WHERE m.organization_id=? AND m.conversation_id=? AND m.external_id=?
       AND c.financing_private_inbound_id IS NULL
       AND m.direction='inbound' AND m.type='text' AND m.content_available=1
       AND m.id=(SELECT first.id FROM messages first
         WHERE first.organization_id=m.organization_id AND first.conversation_id=m.conversation_id
           AND first.direction='inbound'
         ORDER BY COALESCE(first.external_created_at,strftime('%Y-%m-%dT%H:%M:%fZ',first.created_at)),first.rowid LIMIT 1)
       AND l.status IN ('new','not_contacted','in_service','hot','qualified','follow_up','cold')
       AND l.financial_pending=0 AND NOT ${hasManualLeadStatusOverride("l")}`,
  ).bind(organizationId, conversationId, inboundExternalId)
    .first<{ body: string | null; leadId: string }>()
  const form = row?.body ? parsePriorityForm(row.body) : null
  if (!row || !form) return

  const noEvent = `NOT EXISTS (SELECT 1 FROM priority_form_events
    WHERE organization_id=? AND inbound_external_id=?)`
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE leads SET status='hot',ai_score=MAX(COALESCE(ai_score,0),70),
       product_interest=?,payment_method='Financiamento',purchase_timeline=?,
       ai_summary='Formulário: interesse imediato em financiamento; nome limpo e bom score autodeclarados. Crédito sujeito à análise.',
       next_action='Priorizar atendimento do formulário',updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=? AND financial_pending=0
         AND status IN ('new','not_contacted','in_service','hot','qualified','follow_up','cold')
         AND NOT ${hasManualLeadStatusOverride("leads")} AND ${noEvent}`,
    ).bind(form.model, form.timeline, row.leadId, organizationId, organizationId, inboundExternalId),
    env.DB.prepare(
      `UPDATE conversations SET priority=1,human_requested_at=COALESCE(human_requested_at,CURRENT_TIMESTAMP),
       updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=? AND ${noEvent}
       AND EXISTS (SELECT 1 FROM leads l WHERE l.id=? AND l.organization_id=?
         AND l.status='hot' AND l.financial_pending=0 AND NOT ${hasManualLeadStatusOverride("l")})`,
    ).bind(conversationId, organizationId, organizationId, inboundExternalId, row.leadId, organizationId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO priority_form_events(organization_id,conversation_id,inbound_external_id)
       SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM leads l WHERE l.id=? AND l.organization_id=?
         AND l.status='hot' AND l.financial_pending=0 AND NOT ${hasManualLeadStatusOverride("l")})`,
    ).bind(organizationId, conversationId, inboundExternalId, row.leadId, organizationId),
  ])
}
