import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../worker/index"

vi.mock("../worker/ai", () => ({ classifyLead: vi.fn() }))

import { classifyLead } from "../worker/ai"
import {
  enqueueLeadClassification,
  processPendingLeadClassifications,
} from "../worker/lead-classification-jobs"

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Goo','goo');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at) VALUES('sub','org','active','scale',datetime('now','+30 days'));
    INSERT INTO contacts(id,organization_id,phone_e164,name)
      VALUES('contact','org','15551234567','Cliente');
    INSERT INTO integrations(id,organization_id,provider)
      VALUES('integration','org','meta_whatsapp');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id)
      VALUES('conversation','org','contact','integration');
    INSERT INTO ai_settings(organization_id,lead_classification_enabled)
      VALUES('org',1);
  `)
  const env = {
    OPENAI_API_KEY: "test-key",
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          bind(...values: unknown[]) { args = values; return this },
          async first() { return db.prepare(sql).get(...args as never[]) ?? null },
          async run() {
            const result = db.prepare(sql).run(...args as never[])
            return { meta: { changes: Number(result.changes) } }
          },
        }
      },
    },
  } as unknown as Env
  return { db, env }
}

describe("classificação silenciosa dos leads", () => {
  it("queues each inbound once and classifies without media in the background", async () => {
    const { db, env } = setup()
    vi.mocked(classifyLead).mockResolvedValue(undefined)

    await enqueueLeadClassification(env, "org", "conversation", "inbound-1")
    await enqueueLeadClassification(env, "org", "conversation", "inbound-1")
    expect(db.prepare("SELECT COUNT(*) count FROM lead_classification_jobs").get())
      .toMatchObject({ count: 1 })
    expect(db.prepare(
      `SELECT j.status,j.next_attempt_at<=CURRENT_TIMESTAMP ready,s.lead_classification_enabled enabled
       FROM lead_classification_jobs j JOIN ai_settings s ON s.organization_id=j.organization_id`,
    ).get()).toMatchObject({ status: "pending", ready: 1, enabled: 1 })

    await processPendingLeadClassifications(env)
    expect(db.prepare("SELECT status,attempts,error_summary FROM lead_classification_jobs").get())
      .toMatchObject({ status: "completed", attempts: 1, error_summary: null })
    expect(classifyLead).toHaveBeenCalledWith(
      env,
      "org",
      "conversation",
      "inbound-1",
      false,
    )
    db.close()
  })

  it("cancels pending work when silent classification is switched off", async () => {
    const { db, env } = setup()
    await enqueueLeadClassification(env, "org", "conversation", "inbound-2")
    db.prepare("UPDATE ai_settings SET lead_classification_enabled=0 WHERE organization_id='org'").run()

    await processPendingLeadClassifications(env)

    expect(classifyLead).not.toHaveBeenCalled()
    expect(db.prepare("SELECT status FROM lead_classification_jobs").get())
      .toMatchObject({ status: "cancelled" })
    db.close()
  })
})
