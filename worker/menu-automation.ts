import type { Env } from "./index"
import { canUseChannels } from "./billing"
import { validateWorkflowDefinition } from "./workflow-model"
import { executeInboundWorkflows } from "./workflows"
import { sendText } from "./whatsapp"

const DEFAULT_TIMEOUT_MINUTES = 30
const DEFAULT_CLOSE_MESSAGE = "Como não tivemos retorno, vou encerrar este atendimento por enquanto. Quando quiser continuar, basta mandar uma nova mensagem."

function automationSettings(definition: ReturnType<typeof validateWorkflowDefinition>["definition"]) {
  const trigger = definition?.nodes.find((node) => node.type === "trigger")
  if (!trigger || trigger.config.automationOnly !== true) return null
  return {
    timeoutMinutes: typeof trigger.config.automationTimeoutMinutes === "number"
      ? trigger.config.automationTimeoutMinutes : DEFAULT_TIMEOUT_MINUTES,
    closeMessage: typeof trigger.config.automationTimeoutMessage === "string"
      ? trigger.config.automationTimeoutMessage : DEFAULT_CLOSE_MESSAGE,
  }
}

async function renewSession(env: Env, organizationId: string, conversationId: string, inboundExternalId: string) {
  await env.DB.prepare(
    `UPDATE menu_automation_sessions
     SET expires_at=datetime('now','+'||timeout_minutes||' minutes'),updated_at=CURRENT_TIMESTAMP
     WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='active'`,
  ).bind(organizationId, conversationId, inboundExternalId).run()
}

export async function runMenuAutomation(
  env: Env,
  organizationId: string,
  conversationId: string,
  inboundExternalId: string,
) {
  const flows = await env.DB.prepare(
    "SELECT id,published_json FROM workflows WHERE organization_id=? AND status='active' AND published_json IS NOT NULL",
  ).bind(organizationId).all<{ id: string; published_json: string }>()
  const active = flows.results.flatMap((row) => {
    try {
      const result = validateWorkflowDefinition(JSON.parse(row.published_json))
      const settings = automationSettings(result.definition)
      return result.definition && settings ? [{ id: row.id, definition: result.definition, settings }] : []
    } catch (error) {
      console.error("menu_automation_invalid_workflow", { organizationId, workflowId: row.id, error })
      return []
    }
  })[0]
  if (!active) return false

  const current = await env.DB.prepare(
    `SELECT
       (SELECT external_id FROM messages WHERE organization_id=? AND conversation_id=? AND direction='inbound' ORDER BY rowid DESC LIMIT 1) latestInbound,
       c.assigned_to assignedTo,c.financing_private_inbound_id privateInboundId
     FROM conversations c WHERE c.id=? AND c.organization_id=?`,
  ).bind(organizationId, conversationId, conversationId, organizationId)
    .first<{ latestInbound: string | null; assignedTo: string | null; privateInboundId: string | null }>()
  if (current?.latestInbound !== inboundExternalId) return true
  if (current.assignedTo) {
    await env.DB.prepare(
      `UPDATE menu_automation_sessions SET status='handed_off',expires_at=NULL,updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND conversation_id=? AND status='active'`,
    ).bind(organizationId, conversationId).run()
    return true
  }
  if (current.privateInboundId) return true

  const existing = await env.DB.prepare(
    `SELECT status,inbound_external_id inboundExternalId,
       CASE WHEN expires_at IS NULL OR julianday(expires_at)<=julianday('now') THEN 1 ELSE 0 END expired
     FROM menu_automation_sessions WHERE organization_id=? AND conversation_id=?`,
  ).bind(organizationId, conversationId)
    .first<{ status: string; inboundExternalId: string; expired: number }>()

  if (existing?.status === "handed_off") return true
  if (existing?.status === "waiting_catalog" && existing.inboundExternalId === inboundExternalId)
    return true
  const newSession = existing?.status !== "active" || existing.expired === 1
  const { timeoutMinutes, closeMessage } = active.settings

  if (newSession) {
    await env.DB.prepare(
      `UPDATE conversations SET human_requested_at=NULL,
       ai_state=CASE WHEN ai_state='HUMANO' THEN 'IA_ATIVA' ELSE ai_state END,
       updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=? AND assigned_to IS NULL`,
    ).bind(conversationId, organizationId).run()
  }
  await env.DB.prepare(
    `INSERT INTO menu_automation_sessions(
       conversation_id,organization_id,workflow_id,inbound_external_id,status,
       timeout_minutes,close_message,expires_at
     ) VALUES(?,?,?,?,'active',?,?,datetime('now','+'||?||' minutes'))
     ON CONFLICT(conversation_id) DO UPDATE SET
       organization_id=excluded.organization_id,workflow_id=excluded.workflow_id,
       inbound_external_id=excluded.inbound_external_id,status='active',
       timeout_minutes=excluded.timeout_minutes,close_message=excluded.close_message,
       expires_at=excluded.expires_at,updated_at=CURRENT_TIMESTAMP`,
  ).bind(
    conversationId, organizationId, active.id, inboundExternalId,
    timeoutMinutes, closeMessage, timeoutMinutes,
  ).run()

  const sender = { userId: "", organizationId, role: "ai" as const }
  await executeInboundWorkflows(env, organizationId, conversationId, inboundExternalId, {
    sendMessage: async (text, aiReplyKey) => {
      const response = await sendText(env, sender, conversationId, text, { aiReplyKey })
      if (!response.ok) throw new Error("Não foi possível enviar a mensagem do atendimento automático.")
      await renewSession(env, organizationId, conversationId, inboundExternalId)
    },
    sendList: async (text, list, aiReplyKey) => {
      const response = await sendText(env, sender, conversationId, text, { list, aiReplyKey })
      if (!response.ok) throw new Error("Não foi possível enviar o menu do atendimento automático.")
      await renewSession(env, organizationId, conversationId, inboundExternalId)
    },
    sendCatalog: async continuation => {
      const { queueCatalogDelivery } = await import("./catalog")
      const result = await queueCatalogDelivery(env, organizationId, conversationId, inboundExternalId, continuation)
      if (result.status === "FALHOU" || result.erro) throw new Error(result.erro ?? "Falha no catálogo.")
      if (continuation) {
        await env.DB.prepare(
          `UPDATE menu_automation_sessions SET status='waiting_catalog',expires_at=NULL,
           updated_at=CURRENT_TIMESTAMP
           WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='active'`,
        ).bind(organizationId, conversationId, inboundExternalId).run()
      }
    },
    endAutomationSession: async () => {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE menu_automation_sessions SET status='closed',expires_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='active'`,
        ).bind(organizationId, conversationId, inboundExternalId),
        env.DB.prepare(
          `UPDATE conversations SET status='resolved',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND assigned_to IS NULL
             AND (SELECT inbound.external_id FROM messages inbound
                  WHERE inbound.organization_id=? AND inbound.conversation_id=?
                    AND inbound.direction='inbound' ORDER BY inbound.rowid DESC LIMIT 1)=?
             AND EXISTS (SELECT 1 FROM menu_automation_sessions
                         WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='closed')`,
        ).bind(conversationId, organizationId, organizationId, conversationId, inboundExternalId,
          organizationId, conversationId, inboundExternalId),
      ])
    },
    handoffAutomationSession: async () => {
      await env.DB.prepare(
        `UPDATE menu_automation_sessions SET status='handed_off',expires_at=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='active'`,
      ).bind(organizationId, conversationId, inboundExternalId).run()
    },
  }, true, newSession)
  return true
}

export async function processMenuAutomationTimeouts(env: Env) {
  const sessions = await env.DB.prepare(
    `SELECT s.organization_id organizationId,s.conversation_id conversationId,
       s.inbound_external_id inboundExternalId,s.close_message closeMessage
     FROM menu_automation_sessions s
     JOIN conversations c ON c.id=s.conversation_id AND c.organization_id=s.organization_id
     WHERE s.status='active' AND s.expires_at IS NOT NULL
       AND julianday(s.expires_at)<=julianday('now')
     ORDER BY s.expires_at LIMIT 100`,
  ).all<{ organizationId: string; conversationId: string; inboundExternalId: string; closeMessage: string }>()

  for (const session of sessions.results) {
    if (!(await canUseChannels(env, session.organizationId))) continue
    const assignee = await env.DB.prepare(
      "SELECT assigned_to assignedTo FROM conversations WHERE id=? AND organization_id=?",
    ).bind(session.conversationId, session.organizationId)
      .first<{ assignedTo: string | null }>()
    if (assignee?.assignedTo) {
      await env.DB.prepare(
        `UPDATE menu_automation_sessions SET status='handed_off',expires_at=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='active'`,
      ).bind(session.organizationId, session.conversationId, session.inboundExternalId).run()
      continue
    }

    const sender = { userId: "", organizationId: session.organizationId, role: "ai" as const }
    const response = await sendText(env, sender, session.conversationId, session.closeMessage, {
      aiReplyKey: `ai:menu-timeout:${session.conversationId}:${session.inboundExternalId}`,
      beforeSend: async () => {
        const current = await env.DB.prepare(
          `SELECT 1 FROM menu_automation_sessions s
           JOIN conversations c ON c.id=s.conversation_id AND c.organization_id=s.organization_id
           WHERE s.organization_id=? AND s.conversation_id=? AND s.inbound_external_id=?
             AND s.status='active' AND julianday(s.expires_at)<=julianday('now')
             AND c.assigned_to IS NULL
             AND (SELECT inbound.external_id FROM messages inbound
                  WHERE inbound.organization_id=s.organization_id AND inbound.conversation_id=s.conversation_id
                    AND inbound.direction='inbound' ORDER BY inbound.rowid DESC LIMIT 1)=s.inbound_external_id`,
        ).bind(session.organizationId, session.conversationId, session.inboundExternalId).first()
        return !!current
      },
    })
    if (!response.ok) {
      const latest = await env.DB.prepare(
        `SELECT s.inbound_external_id inboundExternalId,s.status,c.assigned_to assignedTo
         FROM menu_automation_sessions s
         JOIN conversations c ON c.id=s.conversation_id AND c.organization_id=s.organization_id
         WHERE s.organization_id=? AND s.conversation_id=?`,
      ).bind(session.organizationId, session.conversationId)
        .first<{ inboundExternalId: string; status: string; assignedTo: string | null }>()
      if (latest?.inboundExternalId !== session.inboundExternalId || latest.status !== "active")
        continue
      if (latest.assignedTo) {
        await env.DB.prepare(
          `UPDATE menu_automation_sessions SET status='handed_off',expires_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='active'`,
        ).bind(session.organizationId, session.conversationId, session.inboundExternalId).run()
        continue
      }
      console.error("menu_automation_timeout_send_failed", {
        organizationId: session.organizationId,
        conversationId: session.conversationId,
        inboundExternalId: session.inboundExternalId,
        status: response.status,
      })
      continue
    }

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE menu_automation_sessions SET status='closed',expires_at=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND conversation_id=? AND inbound_external_id=?
           AND status='active' AND julianday(expires_at)<=julianday('now')`,
      ).bind(session.organizationId, session.conversationId, session.inboundExternalId),
      env.DB.prepare(
        `UPDATE conversations SET status='resolved',updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=? AND assigned_to IS NULL
           AND (SELECT inbound.external_id FROM messages inbound
                WHERE inbound.organization_id=? AND inbound.conversation_id=?
                  AND inbound.direction='inbound' ORDER BY inbound.rowid DESC LIMIT 1)=?
           AND EXISTS (SELECT 1 FROM menu_automation_sessions
                       WHERE organization_id=? AND conversation_id=? AND inbound_external_id=? AND status='closed')`,
      ).bind(session.conversationId, session.organizationId, session.organizationId, session.conversationId,
        session.inboundExternalId, session.organizationId, session.conversationId, session.inboundExternalId),
    ])
  }
}
