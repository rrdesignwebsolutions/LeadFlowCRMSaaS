import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env, Session } from "../worker/index"
import {
  aiRoutes,
  processPendingReferenceLearning,
  replyToWebchat,
} from "../worker/ai"

const auth: Session = { userId: "admin", organizationId: "org", role: "admin" }

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Loja','loja');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at) VALUES('sub','org','active','scale',datetime('now','+30 days'));
    INSERT INTO users(id,email,name,password_hash,password_salt) VALUES
      ('admin','admin@example.test','Admin','hash','salt'),
      ('anderson','anderson@example.test','Anderson Silva','hash','salt'),
      ('agent','agent@example.test','Outro atendente','hash','salt');
    INSERT INTO organization_members(organization_id,user_id,role) VALUES
      ('org','admin','admin'),('org','anderson','agent'),('org','agent','agent');
  `)
  const env = {
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          bind(...values: unknown[]) { args = values; return this },
          async first() { return db.prepare(sql).get(...args as never[]) ?? null },
          async all() { return { results: db.prepare(sql).all(...args as never[]) } },
          async run() { return { meta: { changes: Number(db.prepare(sql).run(...args as never[]).changes) } } },
        }
      },
    },
    OPENAI_API_KEY: "test",
  } as unknown as Env
  const call = (method: string, body?: unknown, path = "/api/ai/settings") => {
    const url = new URL(`https://example.test${path}`)
    const request = new Request(url, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    })
    return aiRoutes(request, env, url, auth)
  }
  return { db, env, call }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("aprendizado contínuo de referência humana", () => {
  it("não envia conversas de financiamento protegidas para aprendizado, mesmo com venda", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('contact','org','15551234567');
      INSERT INTO integrations(id,organization_id,provider) VALUES('integration','org','meta_whatsapp');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,financing_private_inbound_id)
        VALUES('conversation','org','contact','integration','trigger');
      INSERT INTO leads(id,organization_id,contact_id) VALUES('lead','org','contact');
      INSERT INTO ai_settings(organization_id,enabled,learning_enabled,learning_reference_user_id) VALUES('org',1,1,'anderson');
      INSERT INTO ai_learning_profiles(organization_id,reference_user_id) VALUES('org','anderson');
      INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,sent_by)
        VALUES('human','org','conversation','outbound','text','dados de financiamento','sent',0,'anderson');
      INSERT INTO sales(id,organization_id,lead_id,amount_cents,sold_at,confirmed_by)
        VALUES('sale','org','lead',100000,'2026-12-01T12:00:00.000Z','admin');
    `)
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    await processPendingReferenceLearning(env)
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })

  it("sugere Anderson quando único, exige membro ativo e reinicia a memória ao trocar a referência", async () => {
    const { db, call } = setup()
    const settings = await (await call("GET"))?.json() as {
      suggestedLearningReferenceUserId: string | null
      settings: { learningEnabled: boolean }
    }
    expect(settings).toMatchObject({
      suggestedLearningReferenceUserId: "anderson",
      settings: { learningEnabled: false },
    })

    expect((await call("PUT", {
      learningEnabled: true,
      learningReferenceUserId: "missing",
    }))?.status).toBe(400)

    expect((await call("PUT", {
      learningEnabled: true,
      learningReferenceUserId: "anderson",
    }))?.status).toBe(200)
    db.exec(`
      UPDATE ai_learning_profiles SET profile='Perfil anterior',
        last_processed_message_rowid=42,learned_samples=3 WHERE organization_id='org';
    `)
    expect((await call("PUT", {
      learningEnabled: true,
      learningReferenceUserId: "agent",
    }))?.status).toBe(200)
    expect(db.prepare(
      "SELECT reference_user_id,profile,last_processed_message_rowid,learned_samples FROM ai_learning_profiles",
    ).get()).toEqual({
      reference_user_id: "agent",
      profile: "",
      last_processed_message_rowid: 0,
      learned_samples: 0,
    })
    db.close()
  })

  it("aprende com autoria identificada, diferencia os papéis e só considera venda confirmada no CRM", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO contacts(id,organization_id,name,phone_e164)
        VALUES('contact','org','Cliente Confidencial','+15551234567');
      INSERT INTO integrations(id,organization_id,provider)
        VALUES('integration','org','meta_whatsapp');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id)
        VALUES('conversation','org','contact','integration');
      INSERT INTO leads(id,organization_id,contact_id)
        VALUES('lead','org','contact');
      INSERT INTO ai_settings(organization_id,enabled,assistant_name,learning_enabled,learning_reference_user_id)
        VALUES('org',1,'Theo',1,'anderson');
      INSERT INTO ai_learning_profiles(organization_id,reference_user_id)
        VALUES('org','anderson');
      INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,sent_by)
        VALUES
          ('customer','org','conversation','inbound','text','Meu contato é +1 555 123 4567 e está caro.','received',0,NULL),
          ('ai','org','conversation','outbound','text','O preço é o informado no catálogo.','sent',1,NULL),
          ('other-message','org','conversation','outbound','text','Mensagem de outro atendente.','sent',0,'agent'),
          ('anderson-message','org','conversation','outbound','text','Entendo! Vamos ver uma condição que fique confortável.','sent',0,'anderson');
      INSERT INTO sales(id,organization_id,lead_id,amount_cents,sold_at,confirmed_by)
        VALUES('sale','org','lead',100000,'2026-12-01T12:00:00.000Z','admin');
    `)

    const providerCalls: Array<Record<string, unknown>> = []
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      providerCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({
        output: [{
          type: "message",
          content: [{ type: "output_text", text: JSON.stringify({ profile: "Tom informal, acolhedor e consultivo." }) }],
        }],
      }))
    }))

    await processPendingReferenceLearning(env)

    expect(providerCalls).toHaveLength(1)
    const input = providerCalls[0]!.input as Array<{ content: Array<{ text: string }> }>
    const training = JSON.parse(input[0]!.content[0]!.text) as {
      samples: Array<{ confirmedSale: boolean; messages: string[] }>
    }
    expect(training.samples).toHaveLength(1)
    expect(training.samples[0]).toMatchObject({ confirmedSale: true })
    expect(training.samples[0]!.messages.join("\n")).toContain("CLIENTE:")
    expect(training.samples[0]!.messages.join("\n")).toContain("IA (Theo):")
    expect(training.samples[0]!.messages.join("\n")).toContain("ATENDENTE DE REFERÊNCIA (Anderson Silva):")
    expect(training.samples[0]!.messages.join("\n")).toContain("OUTRO ATENDENTE HUMANO:")
    expect(training.samples[0]!.messages.join("\n")).not.toContain("15551234567")
    expect(training.samples[0]!.messages.join("\n")).not.toContain("Cliente Confidencial")

    expect(db.prepare(
      `SELECT profile,learned_samples,last_processed_message_rowid,last_processed_sale_rowid
       FROM ai_learning_profiles`,
    ).get()).toMatchObject({
      profile: "Tom informal, acolhedor e consultivo.",
      learned_samples: 1,
    })
    await processPendingReferenceLearning(env)
    expect(providerCalls).toHaveLength(1)
    db.close()
  })

  it("recupera o perfil persistido no prompt do próximo atendimento, sem trocar a identidade do Theo", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO ai_settings(organization_id,enabled,assistant_name,learning_enabled,learning_reference_user_id)
        VALUES('org',1,'Theo',1,'anderson');
      INSERT INTO ai_learning_profiles(organization_id,reference_user_id,profile,learned_samples)
        VALUES('org','anderson','Tom acolhedor, informal e consultivo.',2);
      INSERT INTO webchat_settings(organization_id,public_key)
        VALUES('org','public-key');
      INSERT INTO webchat_sessions(id,organization_id,public_key,visitor_token_hash,origin_domain,expires_at)
        VALUES('session','org','public-key','visitor-token','example.test',datetime('now','+1 day'));
      INSERT INTO webchat_messages(id,organization_id,session_id,direction,body,status)
        VALUES('inbound','org','session','customer','Quais são as opções?','received');
    `)
    let instructions = ""
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      instructions = (JSON.parse(String(init?.body)) as { instructions: string }).instructions
      return new Response(JSON.stringify({
        output: [{
          type: "message",
          content: [{ type: "output_text", text: "Oi! Posso te ajudar com isso." }],
        }],
      }))
    }))

    await replyToWebchat(env, "org", "session", "inbound")

    expect(instructions).toContain("Tom acolhedor, informal e consultivo.")
    expect(instructions).toContain("você continua sendo Theo")
    expect(db.prepare(
      "SELECT direction,body FROM webchat_messages WHERE id<>'inbound'",
    ).get()).toMatchObject({ direction: "ai", body: "Oi! Posso te ajudar com isso." })

    db.exec(`
      UPDATE ai_settings SET learning_enabled=0 WHERE organization_id='org';
      INSERT INTO webchat_messages(id,organization_id,session_id,direction,body,status)
        VALUES('inbound-2','org','session','customer','Mais uma dúvida.','received');
    `)
    instructions = ""
    await replyToWebchat(env, "org", "session", "inbound-2")
    expect(instructions).not.toContain("Tom acolhedor, informal e consultivo.")
    db.close()
  })

  it("aprende também com mensagens humanas identificadas no chat do site", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO ai_settings(organization_id,enabled,assistant_name,learning_enabled,learning_reference_user_id)
        VALUES('org',1,'Theo',1,'anderson');
      INSERT INTO ai_learning_profiles(organization_id,reference_user_id)
        VALUES('org','anderson');
      INSERT INTO webchat_settings(organization_id,public_key)
        VALUES('org','public-key');
      INSERT INTO webchat_sessions(id,organization_id,public_key,visitor_token_hash,origin_domain,expires_at)
        VALUES('session','org','public-key','visitor-token','example.test',datetime('now','+1 day'));
      INSERT INTO webchat_messages(id,organization_id,session_id,direction,body,status,sent_by)
        VALUES
          ('customer','org','session','customer','Estou em dúvida sobre o modelo.','received',NULL),
          ('ai','org','session','ai','Posso ajudar com as opções disponíveis.','accepted',NULL),
          ('other','org','session','agent','Mensagem de outro atendente.','accepted','agent'),
          ('anderson','org','session','agent','Claro! O que é mais importante para você?','accepted','anderson');
    `)
    let requestBody: Record<string, unknown> | null = null
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({
        output: [{
          type: "message",
          content: [{ type: "output_text", text: JSON.stringify({ profile: "Tom direto, com perguntas simples." }) }],
        }],
      }))
    }))

    await processPendingReferenceLearning(env)

    const input = requestBody!.input as Array<{ content: Array<{ text: string }> }>
    const training = JSON.parse(input[0]!.content[0]!.text) as {
      samples: Array<{ channel: string; confirmedSale: boolean; messages: string[] }>
    }
    expect(training.samples).toHaveLength(1)
    expect(training.samples[0]).toMatchObject({
      channel: "chat do site",
      confirmedSale: false,
    })
    expect(training.samples[0]!.messages.join("\n")).toContain("CLIENTE:")
    expect(training.samples[0]!.messages.join("\n")).toContain("IA (Theo):")
    expect(training.samples[0]!.messages.join("\n")).toContain("OUTRO ATENDENTE HUMANO:")
    expect(training.samples[0]!.messages.join("\n")).toContain("ATENDENTE DE REFERÊNCIA (Anderson Silva):")
    expect(db.prepare(
      "SELECT last_processed_webchat_rowid,learned_samples FROM ai_learning_profiles",
    ).get()).toMatchObject({ last_processed_webchat_rowid: expect.any(Number), learned_samples: 1 })
    db.close()
  })
})
