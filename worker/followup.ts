import type { Env } from "./index"
import { canUseChannels } from "./billing"
import { generateConversationFollowup } from "./ai"
import { sendText } from "./whatsapp"

type Candidate = {
  organizationId: string
  conversationId: string
  inboundId: string
  outboundId: string
  assistantName: string
  instructions: string
  sequenceEnabled: number
}

const eligibleSql = `
  SELECT c.organization_id organizationId,c.id conversationId,
    incoming.id inboundId,outgoing.id outboundId,
    s.assistant_name assistantName,s.instructions,s.followup_sequence_enabled sequenceEnabled
  FROM conversations c
  JOIN ai_settings s ON s.organization_id=c.organization_id
  JOIN integrations i ON i.id=c.integration_id AND i.organization_id=c.organization_id
  JOIN leads l ON l.organization_id=c.organization_id AND l.contact_id=c.contact_id
  JOIN messages incoming ON incoming.id=(
    SELECT m.id FROM messages m WHERE m.organization_id=c.organization_id
      AND m.conversation_id=c.id AND m.direction='inbound' AND m.status='received'
    ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1
  )
  JOIN messages outgoing ON outgoing.id=(
    SELECT m.id FROM messages m WHERE m.organization_id=c.organization_id
      AND m.conversation_id=c.id AND m.id<>COALESCE(?,'')
      AND (m.direction='inbound' OR m.status<>'failed')
    ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1
  )
  WHERE s.enabled=1 AND s.followup_enabled=1 AND s.followup_enabled_at IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM workflows w, json_each(CASE WHEN json_valid(w.published_json) THEN w.published_json ELSE '{"nodes":[]}' END, '$.nodes') n
      WHERE w.organization_id=c.organization_id AND w.status='active'
        AND json_extract(n.value,'$.type')='trigger' AND json_extract(n.value,'$.config.automationOnly')=1
    )
    AND c.status='open' AND c.ai_state='IA_ATIVA' AND c.assigned_to IS NULL
    AND c.financing_private_inbound_id IS NULL
    AND c.human_requested_at IS NULL AND i.provider='meta_whatsapp' AND i.status='connected'
    AND l.status NOT IN ('sold','lost')
    AND incoming.external_id IS NOT NULL AND incoming.content_available=1
    AND ((s.followup_sequence_enabled=1 AND s.followup_include_existing=1) OR
      (julianday(incoming.created_at)>=julianday(s.followup_enabled_at)
       AND julianday(COALESCE(incoming.external_created_at,incoming.created_at))>=julianday(s.followup_enabled_at)))
    AND julianday(COALESCE(incoming.external_created_at,incoming.created_at))>julianday('now','-24 hours')
    AND outgoing.direction='outbound' AND outgoing.is_ai=1
    AND outgoing.status IN ('accepted','sent','delivered','read')
    AND julianday(outgoing.created_at)<=julianday('now','-15 minutes')
    AND NOT EXISTS (
      SELECT 1 FROM messages h WHERE h.organization_id=c.organization_id AND h.conversation_id=c.id
        AND h.direction='outbound' AND h.is_ai=0 AND h.status<>'failed'
        AND (c.ai_resumed_at IS NULL OR julianday(COALESCE(h.external_created_at,h.created_at))>julianday(c.ai_resumed_at))
    )
    AND NOT EXISTS (
      SELECT 1 FROM whatsapp_processing_jobs j WHERE j.organization_id=c.organization_id
        AND j.conversation_id=c.id AND j.status IN ('pending','processing','needs_review')
    )
    AND NOT EXISTS (
      SELECT 1 FROM catalog_delivery_jobs j WHERE j.organization_id=c.organization_id
        AND j.conversation_id=c.id AND j.status IN ('pending','processing')
    )
    AND NOT EXISTS (
      SELECT 1 FROM catalog_video_deliveries j WHERE j.organization_id=c.organization_id
        AND j.conversation_id=c.id AND j.status IN ('pending','processing')
    )
`

type SequenceCandidate = Candidate & { firstJobId: string; nextStep: number }

function isSequenceCandidate(candidate: Candidate): candidate is SequenceCandidate {
  return "firstJobId" in candidate && typeof candidate.firstJobId === "string" &&
    "nextStep" in candidate && typeof candidate.nextStep === "number"
}

const eligibleSequenceSql = `
  SELECT base.*,f.id firstJobId,COALESCE(step.step,1)+1 nextStep
  FROM (${eligibleSql}) base
  JOIN ai_followup_jobs f ON f.organization_id=base.organizationId
    AND f.conversation_id=base.conversationId AND f.inbound_message_id=base.inboundId AND f.status='sent'
  LEFT JOIN ai_followup_sequence_steps step ON step.first_job_id=f.id
    AND step.step=(SELECT MAX(x.step) FROM ai_followup_sequence_steps x WHERE x.first_job_id=f.id AND x.id<>COALESCE(?,''))
  JOIN messages previous ON previous.id=COALESCE(step.message_id,f.message_id)
    AND previous.organization_id=base.organizationId AND previous.conversation_id=base.conversationId
  JOIN messages incoming ON incoming.id=base.inboundId AND incoming.organization_id=base.organizationId
  WHERE base.sequenceEnabled=1 AND (step.id IS NULL OR step.status='sent')
    AND COALESCE(step.step,1)<4 AND previous.id=base.outboundId
    AND julianday(previous.created_at)<=julianday('now','-30 minutes')
    AND (COALESCE(step.step,1)<3 OR
      julianday(COALESCE(incoming.external_created_at,incoming.created_at))<=julianday('now','-23 hours'))
`

async function stillEligible(env: Env, candidate: Candidate, ignoreMessageId: string | null = null) {
  const row = await env.DB.prepare(
    `${eligibleSql} AND c.organization_id=? AND c.id=? AND incoming.id=? AND outgoing.id=?`,
  ).bind(ignoreMessageId, candidate.organizationId, candidate.conversationId, candidate.inboundId, candidate.outboundId)
    .first<Candidate>()
  return !!row
}

async function stillEligibleSequence(env: Env, candidate: SequenceCandidate, ignoreMessageId: string | null = null, currentJobId: string | null = null) {
  const row = await env.DB.prepare(
    `${eligibleSequenceSql} AND base.organizationId=? AND base.conversationId=? AND base.inboundId=?
     AND base.outboundId=? AND f.id=? AND COALESCE(step.step,1)+1=?`,
  ).bind(ignoreMessageId, currentJobId, candidate.organizationId, candidate.conversationId, candidate.inboundId,
    candidate.outboundId, candidate.firstJobId, candidate.nextStep).first()
  return !!row
}

function optedOut(text: string) {
  const normalized = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  return /\b(pare de|parar de|nao (?:me )?(?:mande|mandem|envie|enviem|envia|ligue|quero receber|quero mais receber)|nao (?:quero|desejo) (?:que me (?:mande|envie)|mais (?:mensagens|contato)|receber)|remova meu numero|exclua meu numero|nao entre em contato|nao quero (?:mais )?contato|descadastrar|cancelar inscricao)\b/.test(normalized)
}

async function hasOptOut(env: Env, candidate: Candidate) {
  let before: number | null = null
  for (;;) {
    const rows: Array<{ cursor: number; body: string }> = (await env.DB.prepare(
      `SELECT rowid cursor,body FROM messages WHERE organization_id=? AND conversation_id=?
        AND direction='inbound' AND body IS NOT NULL AND (? IS NULL OR rowid<?)
        AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=messages.conversation_id
          AND c.organization_id=messages.organization_id AND c.financing_private_inbound_id IS NULL)
       ORDER BY rowid DESC LIMIT 100`,
    ).bind(candidate.organizationId, candidate.conversationId, before, before)
      .all<{ cursor: number; body: string }>()).results
    if (rows.some((row) => optedOut(row.body))) return true
    if (rows.length < 100) return false
    before = rows[rows.length - 1]!.cursor
  }
}

export async function processConversationFollowups(env: Env, limit = 20) {
  if (!env.OPENAI_API_KEY) return
  const recovered = await env.DB.prepare(
    `UPDATE ai_followup_jobs SET status='needs_review',error_summary='Execução interrompida; resultado incerto.',
      locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='processing' AND locked_until<=CURRENT_TIMESTAMP`,
  ).run()
  if (recovered.meta.changes) console.error("ai_followup_interrupted", { count: recovered.meta.changes })
  const recoveredSteps = await env.DB.prepare(
    `UPDATE ai_followup_sequence_steps SET status='needs_review',error_summary='Execução interrompida; resultado incerto.',
      locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='processing' AND locked_until<=CURRENT_TIMESTAMP`,
  ).run()
  if (recoveredSteps.meta.changes) console.error("ai_followup_sequence_interrupted", { count: recoveredSteps.meta.changes })

  const candidates = await env.DB.prepare(
    `${eligibleSql}
     AND NOT EXISTS (SELECT 1 FROM ai_followup_jobs f WHERE f.organization_id=c.organization_id
       AND f.conversation_id=c.id AND f.inbound_message_id=incoming.id)
     AND (s.followup_sequence_enabled=1 OR
       (SELECT COUNT(*) FROM ai_followup_jobs f WHERE f.organization_id=c.organization_id
       AND f.conversation_id=c.id AND f.status IN ('processing','sent','needs_review'))<3)
     ORDER BY outgoing.created_at,c.id LIMIT ?`,
  ).bind(null, limit).all<Candidate>()
  const sequenceCandidates = await env.DB.prepare(
    `${eligibleSequenceSql} ORDER BY previous.created_at,base.conversationId LIMIT ?`,
  ).bind(null, null, limit).all<SequenceCandidate>()

  for (const candidate of [...candidates.results, ...sequenceCandidates.results]) {
    if (!(await canUseChannels(env, candidate.organizationId))) continue
    const sequence = isSequenceCandidate(candidate) ? candidate : null
    let jobId: string | null = null
    const eligible = (ignoreMessageId: string | null = null) => sequence
      ? stillEligibleSequence(env, sequence, ignoreMessageId, jobId)
      : stillEligible(env, candidate, ignoreMessageId)
    const jobTable = sequence ? "ai_followup_sequence_steps" : "ai_followup_jobs"
    const lockId = crypto.randomUUID()
    const locked = await env.DB.prepare(
      `UPDATE conversations SET ai_reply_lock=?,ai_reply_lock_until=datetime('now','+5 minutes')
       WHERE id=? AND organization_id=? AND (ai_reply_lock IS NULL OR ai_reply_lock_until<=CURRENT_TIMESTAMP)`,
    ).bind(lockId, candidate.conversationId, candidate.organizationId).run()
    if (!locked.meta.changes) continue
    try {
      if (!await eligible()) continue
      jobId = crypto.randomUUID()
      const created = sequence
        ? await env.DB.prepare(
          `INSERT OR IGNORE INTO ai_followup_sequence_steps(id,first_job_id,step,locked_until)
           VALUES(?,?,?,datetime('now','+10 minutes'))`,
        ).bind(jobId, sequence.firstJobId, sequence.nextStep).run()
        : await env.DB.prepare(
        `INSERT OR IGNORE INTO ai_followup_jobs(id,organization_id,conversation_id,inbound_message_id,outbound_message_id,locked_until)
         SELECT ?,?,?,?,?,datetime('now','+10 minutes') WHERE
           ?=1 OR (SELECT COUNT(*) FROM ai_followup_jobs WHERE organization_id=? AND conversation_id=?
            AND status IN ('processing','sent','needs_review'))<3`,
      ).bind(jobId, candidate.organizationId, candidate.conversationId, candidate.inboundId, candidate.outboundId,
        candidate.sequenceEnabled, candidate.organizationId, candidate.conversationId).run()
      if (!created.meta.changes) continue
      const history = (await env.DB.prepare(
        `SELECT direction,body FROM messages WHERE organization_id=? AND conversation_id=?
         AND body IS NOT NULL AND (direction='inbound' OR status IN ('accepted','sent','delivered','read'))
         AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=messages.conversation_id
           AND c.organization_id=messages.organization_id AND c.financing_private_inbound_id IS NULL)
         ORDER BY created_at DESC,rowid DESC LIMIT 100`,
      ).bind(candidate.organizationId, candidate.conversationId).all<{ direction: string; body: string }>()).results.reverse()
      const message = !await eligible() || await hasOptOut(env, candidate) || !await eligible()
        ? null
        : await generateConversationFollowup(env, candidate.assistantName, candidate.instructions, history.slice(-30))
      if (!message || !await eligible()) {
        await env.DB.prepare(`UPDATE ${jobTable} SET status='skipped',locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'`)
          .bind(jobId).run()
        continue
      }
      const response = await sendText(
        env, { userId: "", organizationId: candidate.organizationId, role: "ai" },
        candidate.conversationId, message,
        { aiReplyKey: `followup:${candidate.inboundId}${sequence ? `:step:${sequence.nextStep}` : ""}`, beforeSend: (messageId) => eligible(messageId) },
      )
      const result = await response.json() as { messageId?: string; error?: string }
      if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`)
      await env.DB.prepare(`UPDATE ${jobTable} SET status='sent',message_id=?,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'`)
        .bind(result.messageId ?? null, jobId).run()
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erro desconhecido."
      if (jobId) await env.DB.prepare(
        `UPDATE ${jobTable} SET status='needs_review',error_summary=?,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'`,
      ).bind(message.slice(0, 1000), jobId).run()
      console.error("ai_followup_failed", { jobId, error: message })
    } finally {
      await env.DB.prepare("UPDATE conversations SET ai_reply_lock=NULL,ai_reply_lock_until=NULL WHERE id=? AND organization_id=? AND ai_reply_lock=?")
        .bind(candidate.conversationId, candidate.organizationId, lockId).run()
    }
  }
}
