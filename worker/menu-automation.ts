import type { Env } from "./index"
import { validateWorkflowDefinition } from "./workflow-model"
import { executeInboundWorkflows } from "./workflows"
import { sendText } from "./whatsapp"

export async function runMenuAutomation(env: Env, organizationId: string, conversationId: string, inboundExternalId: string) {
  const flows = await env.DB.prepare("SELECT published_json FROM workflows WHERE organization_id=? AND status='active' AND published_json IS NOT NULL")
    .bind(organizationId).all<{ published_json: string }>()
  const enabled = flows.results.some(row => {
    try { return validateWorkflowDefinition(JSON.parse(row.published_json)).definition?.nodes.some(node => node.type === "trigger" && node.config.automationOnly === true) }
    catch { return false }
  })
  if (!enabled) return false
  // Owning the inbound event suppresses AI even during human service or a duplicate job.
  const latest = await env.DB.prepare("SELECT external_id externalId FROM messages WHERE organization_id=? AND conversation_id=? AND direction='inbound' ORDER BY rowid DESC LIMIT 1")
    .bind(organizationId, conversationId).first<{ externalId: string }>()
  if (latest?.externalId !== inboundExternalId) return true
  const sender = { userId: "", organizationId, role: "ai" as const }
  await executeInboundWorkflows(env, organizationId, conversationId, inboundExternalId, {
    sendMessage: async (text, aiReplyKey) => {
      const response = await sendText(env, sender, conversationId, text, { aiReplyKey })
      if (!response.ok) throw new Error("Não foi possível enviar a mensagem do atendimento automático.")
    },
    sendList: async (text, list, aiReplyKey) => {
      const response = await sendText(env, sender, conversationId, text, { list, aiReplyKey })
      if (!response.ok) throw new Error("Não foi possível enviar o menu do atendimento automático.")
    },
    sendCatalog: async continuation => {
      const { queueCatalogDelivery } = await import("./catalog")
      const result = await queueCatalogDelivery(env, organizationId, conversationId, inboundExternalId, continuation)
      if (result.status === "FALHOU" || result.erro) throw new Error(result.erro ?? "Falha no catálogo.")
    },
  }, true)
  return true
}
