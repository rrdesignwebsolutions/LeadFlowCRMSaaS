import type { Env } from "./index"
import { canUseLeadClassification } from "./billing"
import { classifyLead } from "./ai"

const RETRY_SECONDS = [60, 300, 900, 3600]

export async function enqueueLeadClassification(
  env: Env,
  organizationId: string,
  conversationId: string,
  inboundExternalId: string,
) {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO lead_classification_jobs(
       organization_id,conversation_id,inbound_external_id
     )
     SELECT ?,?,? WHERE EXISTS (
       SELECT 1 FROM ai_settings
       WHERE organization_id=? AND lead_classification_enabled=1
     )`,
  )
    .bind(organizationId, conversationId, inboundExternalId, organizationId)
    .run()
}

export async function processPendingLeadClassifications(
  env: Env,
  limit = 10,
) {
  await env.DB.prepare(
    `UPDATE lead_classification_jobs SET status='cancelled',locked_until=NULL,
       error_summary='Classificação silenciosa desativada antes da execução.',
       updated_at=CURRENT_TIMESTAMP
     WHERE status='pending' AND NOT EXISTS (
       SELECT 1 FROM ai_settings
       WHERE organization_id=lead_classification_jobs.organization_id
         AND lead_classification_enabled=1
     )`,
  ).run()

  for (let count = 0; count < limit; count++) {
    const job = await env.DB.prepare(
      `SELECT j.organization_id organizationId,j.conversation_id conversationId,
         j.inbound_external_id inboundExternalId,j.attempts
       FROM lead_classification_jobs j
       JOIN ai_settings s ON s.organization_id=j.organization_id
       WHERE s.lead_classification_enabled=1 AND (
         (j.status='pending' AND j.next_attempt_at<=CURRENT_TIMESTAMP)
         OR (j.status='processing' AND (j.locked_until IS NULL OR j.locked_until<=CURRENT_TIMESTAMP))
       )
       ORDER BY j.created_at LIMIT 1`,
    ).first<{
      organizationId: string
      conversationId: string
      inboundExternalId: string
      attempts: number
    }>()

    if (!job) return
    if (!(await canUseLeadClassification(env, job.organizationId))) {
      await env.DB.prepare(
        `UPDATE lead_classification_jobs SET status='cancelled',locked_until=NULL,
         error_summary='Recurso indisponível no plano atual.',updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND inbound_external_id=?`,
      ).bind(job.organizationId, job.inboundExternalId).run()
      continue
    }

    const claimed = await env.DB.prepare(
      `UPDATE lead_classification_jobs SET status='processing',attempts=attempts+1,
         locked_until=datetime('now','+5 minutes'),updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND inbound_external_id=? AND (
         (status='pending' AND next_attempt_at<=CURRENT_TIMESTAMP)
         OR (status='processing' AND (locked_until IS NULL OR locked_until<=CURRENT_TIMESTAMP))
       ) AND EXISTS (
         SELECT 1 FROM ai_settings
         WHERE organization_id=? AND lead_classification_enabled=1
       )`,
    )
      .bind(job.organizationId, job.inboundExternalId, job.organizationId)
      .run()

    if (!claimed.meta.changes) continue

    const attempts = job.attempts + 1
    try {
      if (!env.OPENAI_API_KEY)
        throw new Error("OPENAI_API_KEY indisponível para classificar o lead.")
      await classifyLead(
        env,
        job.organizationId,
        job.conversationId,
        job.inboundExternalId,
        false,
      )
      await env.DB.prepare(
        `UPDATE lead_classification_jobs SET status='completed',locked_until=NULL,
           error_summary=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND inbound_external_id=? AND status='processing'`,
      )
        .bind(job.organizationId, job.inboundExternalId)
        .run()
    } catch (error) {
      const failed = attempts >= RETRY_SECONDS.length
      const status = failed ? "failed" : "pending"
      const delay = RETRY_SECONDS[Math.min(attempts - 1, RETRY_SECONDS.length - 1)]!
      const summary =
        error instanceof Error ? error.message.slice(0, 200) : "Erro desconhecido"

      await env.DB.prepare(
        `UPDATE lead_classification_jobs SET status=?,locked_until=NULL,
           next_attempt_at=CASE WHEN ?='pending' THEN datetime('now',?) ELSE next_attempt_at END,
           error_summary=?,updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND inbound_external_id=? AND status='processing'`,
      )
        .bind(
          status,
          status,
          `+${delay} seconds`,
          summary,
          job.organizationId,
          job.inboundExternalId,
        )
        .run()

      console.error("lead_classification_job_failed", {
        organizationId: job.organizationId,
        conversationId: job.conversationId,
        attempts,
        status,
        error: summary,
      })
    }
  }
}
