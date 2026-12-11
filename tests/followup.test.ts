import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../worker/index"
import { processConversationFollowups } from "../worker/followup"
import { generateConversationFollowup } from "../worker/ai"
import { sendText } from "../worker/whatsapp"

vi.mock("../worker/ai", () => ({ generateConversationFollowup: vi.fn() }))
vi.mock("../worker/whatsapp", () => ({ sendText: vi.fn() }))

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Loja','loja');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at) VALUES('sub','org','active','scale',datetime('now','+30 days'));
    INSERT INTO contacts(id,organization_id,phone_e164) VALUES('contact','org','15551234567');
    INSERT INTO integrations(id,organization_id,provider,status) VALUES('integration','org','meta_whatsapp','connected');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id,ai_catalog_status) VALUES('conv','org','contact','integration','ENVIADO');
    INSERT INTO leads(id,organization_id,contact_id) VALUES('lead','org','contact');
    INSERT INTO ai_settings(organization_id,enabled,followup_enabled,followup_enabled_at) VALUES('org',1,1,datetime('now','-2 hours'));
    INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,content_available,created_at)
      VALUES('in1','org','conv','ext1','inbound','text','Quanto custa o PIX?','received',1,datetime('now','-20 minutes'));
    INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,created_at)
      VALUES('out1','org','conv','outbound','text','O PIX custa R$ 10.000.','accepted',1,datetime('now','-16 minutes'));
  `)
  const env = {
    OPENAI_API_KEY: "test",
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          bind(...values: unknown[]) { args = values; return this },
          async first() { return db.prepare(sql).get(...args as never[]) },
          async all() { return { results: db.prepare(sql).all(...args as never[]) } },
          async run() { return { meta: { changes: Number(db.prepare(sql).run(...args as never[]).changes) } } },
        }
      },
    },
  } as unknown as Env
  vi.mocked(generateConversationFollowup).mockResolvedValue("Posso ajudar com alguma dúvida sobre o PIX?")
  vi.mocked(sendText).mockImplementation(async (_env, _auth, _conversationId, _text, options) => {
    const id = `followup-${vi.mocked(sendText).mock.calls.length}`
    db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,created_at)
      VALUES(?,'org','conv','outbound','text','retomada','queued',1,datetime('now','-16 minutes'))`).run(id)
    if (options?.beforeSend && !await options.beforeSend(id))
      return new Response(JSON.stringify({ error: "Conversa mudou" }), { status: 409 })
    db.prepare("UPDATE messages SET status='accepted' WHERE id=?").run(id)
    return new Response(JSON.stringify({ messageId: id }), { status: 201 })
  })
  return { db, env }
}

afterEach(() => vi.resetAllMocks())

describe("retomada automática", () => {
  it("executa a sequência de 15, 30, 30 minutos e 23 horas sem duplicar", async () => {
    const { db, env } = setup()
    db.exec("UPDATE ai_settings SET followup_sequence_enabled=1,followup_include_existing=1; UPDATE messages SET created_at=datetime('now','-90 minutes')")
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(1)
    db.exec("UPDATE messages SET created_at=datetime('now','-29 minutes') WHERE id='followup-1'")
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(1)
    db.exec("UPDATE messages SET created_at=datetime('now','-30 minutes') WHERE id='followup-1'")
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(2)
    db.exec("UPDATE messages SET created_at=datetime('now','-60 minutes') WHERE id='followup-1'; UPDATE messages SET created_at=datetime('now','-30 minutes') WHERE id='followup-2'")
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(3)
    db.exec("UPDATE messages SET created_at=datetime('now','-90 minutes') WHERE id='followup-1'; UPDATE messages SET created_at=datetime('now','-60 minutes') WHERE id='followup-2'; UPDATE messages SET created_at=datetime('now','-30 minutes') WHERE id='followup-3'")
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(3)
    db.exec("UPDATE messages SET created_at=datetime('now','-23 hours') WHERE id='in1'")
    await processConversationFollowups(env)
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(4)
    expect(db.prepare("SELECT step,status FROM ai_followup_sequence_steps ORDER BY step").all())
      .toEqual([{ step: 2, status: "sent" }, { step: 3, status: "sent" }, { step: 4, status: "sent" }])
    db.close()
  })

  it("prossegue uma primeira retomada existente e interrompe quando o cliente responde", async () => {
    const { db, env } = setup()
    db.exec("UPDATE messages SET created_at=datetime('now','-90 minutes'); UPDATE ai_settings SET followup_sequence_enabled=1")
    await processConversationFollowups(env)
    db.exec("UPDATE messages SET created_at=datetime('now','-30 minutes') WHERE id='followup-1'")
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(2)
    db.exec(`UPDATE messages SET created_at=datetime('now','-60 minutes') WHERE id='followup-1';
      UPDATE messages SET created_at=datetime('now','-30 minutes') WHERE id='followup-2';
      INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,content_available)
        VALUES('reply','org','conv','reply-ext','inbound','text','Obrigado','received',1);`)
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(2)
    db.close()
  })

  it("não prossegue após recusa da IA nem inclui históricos anteriores sem opção explícita", async () => {
    const { db, env } = setup()
    db.exec("UPDATE ai_settings SET followup_sequence_enabled=1,followup_enabled_at=datetime('now','-10 minutes'); UPDATE messages SET created_at=datetime('now','-90 minutes')")
    await processConversationFollowups(env)
    expect(sendText).not.toHaveBeenCalled()
    db.exec("UPDATE ai_settings SET followup_include_existing=1")
    await processConversationFollowups(env)
    db.exec("UPDATE messages SET created_at=datetime('now','-30 minutes') WHERE id='followup-1'")
    vi.mocked(generateConversationFollowup).mockResolvedValue(null)
    await processConversationFollowups(env)
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(1)
    expect(db.prepare("SELECT step,status FROM ai_followup_sequence_steps").get()).toMatchObject({ step: 2, status: "skipped" })
    db.close()
  })

  it("aguarda 15 minutos, envia uma vez por pausa e respeita três envios no total", async () => {
    const { db, env } = setup()
    db.exec("UPDATE messages SET created_at=datetime('now','-14 minutes') WHERE id='out1'")
    await processConversationFollowups(env)
    expect(sendText).not.toHaveBeenCalled()
    db.exec("UPDATE messages SET created_at=datetime('now','-15 minutes') WHERE id='out1'")
    await processConversationFollowups(env)
    await processConversationFollowups(env)
    expect(sendText).toHaveBeenCalledTimes(1)
    for (let n = 2; n <= 4; n++) {
      db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,content_available,created_at)
        VALUES(?,'org','conv',?,'inbound','text','Tenho outra dúvida sobre PIX','received',1,datetime('now','-16 minutes'))`).run(`in${n}`, `ext${n}`)
      db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,created_at)
        VALUES(?,'org','conv','outbound','text','Posso ajudar.','accepted',1,datetime('now','-16 minutes'))`).run(`out${n}`)
      await processConversationFollowups(env)
    }
    expect(sendText).toHaveBeenCalledTimes(3)
    expect(db.prepare("SELECT COUNT(*) n FROM ai_followup_jobs WHERE status='sent'").get()).toMatchObject({ n: 3 })
    db.close()
  })

  it.each([
    ["ativação posterior", "UPDATE ai_settings SET followup_enabled_at=datetime('now','-10 minutes')"],
    ["IA desativada", "UPDATE ai_settings SET enabled=0"],
    ["função desativada", "UPDATE ai_settings SET followup_enabled=0"],
    ["equipe solicitada", "UPDATE conversations SET human_requested_at=CURRENT_TIMESTAMP"],
    ["coleta protegida", "UPDATE conversations SET financing_private_inbound_id='protected'"],
    ["atendimento humano", "UPDATE conversations SET ai_state='HUMANO'"],
    ["conversa encerrada", "UPDATE conversations SET status='resolved'"],
    ["lead vendido", "UPDATE leads SET status='sold'"],
    ["janela expirada", "UPDATE messages SET external_created_at=datetime('now','-25 hours') WHERE id='in1'"],
  ])("não envia com %s", async (_label, sql) => {
    const { db, env } = setup()
    db.exec(sql)
    await processConversationFollowups(env)
    expect(sendText).not.toHaveBeenCalled()
    db.close()
  })

  it("respeita pedido de não contato e recusa da IA", async () => {
    const { db, env } = setup()
    db.exec("UPDATE messages SET body='Não me mande mais mensagens' WHERE id='in1'")
    await processConversationFollowups(env)
    expect(generateConversationFollowup).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
    expect(db.prepare("SELECT status FROM ai_followup_jobs").get()).toMatchObject({ status: "skipped" })
    db.close()
  })

  it("cancela se o cliente responder enquanto a IA prepara a mensagem", async () => {
    const { db, env } = setup()
    vi.mocked(generateConversationFollowup).mockImplementation(async () => {
      db.exec(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,body,status,content_available)
        VALUES('new','org','conv','new','inbound','Já comprei','received',1)`)
      return "Posso ajudar?"
    })
    await processConversationFollowups(env)
    expect(sendText).not.toHaveBeenCalled()
    expect(db.prepare("SELECT status FROM ai_followup_jobs").get()).toMatchObject({ status: "skipped" })
    db.close()
  })

  it("cancela se o cliente responder imediatamente antes do envio", async () => {
    const { db, env } = setup()
    vi.mocked(sendText).mockImplementation(async (_env, _auth, _conversationId, _text, options) => {
      db.exec(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,body,status,content_available)
        VALUES('new','org','conv','new','inbound','Já comprei','received',1)`)
      expect(await options?.beforeSend?.("queued")).toBe(false)
      return new Response(JSON.stringify({ error: "Conversa mudou" }), { status: 409 })
    })
    await processConversationFollowups(env)
    expect(db.prepare("SELECT status FROM ai_followup_jobs").get()).toMatchObject({ status: "needs_review" })
    db.close()
  })

  it("não reenvia tentativas interrompidas com resultado incerto", async () => {
    const { db, env } = setup()
    db.exec(`INSERT INTO ai_followup_jobs(id,organization_id,conversation_id,inbound_message_id,outbound_message_id,locked_until)
      VALUES('old','org','conv','in1','out1',datetime('now','-1 minute'))`)
    await processConversationFollowups(env)
    expect(sendText).not.toHaveBeenCalled()
    expect(db.prepare("SELECT status FROM ai_followup_jobs").get()).toMatchObject({ status: "needs_review" })
    db.close()
  })
})

it("não usa IA em retomadas quando a empresa publica atendimento por menus", async () => {
  const { db, env } = setup()
  const definition = JSON.stringify({ nodes: [{ type: "trigger", config: { automationOnly: true } }] })
  db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('menus','org','Menus','active',?,?)").run(definition, definition)
  await processConversationFollowups(env)
  expect(generateConversationFollowup).not.toHaveBeenCalled()
  expect(sendText).not.toHaveBeenCalled()
  db.exec("UPDATE workflows SET status='blocked'")
  await processConversationFollowups(env)
  expect(generateConversationFollowup).toHaveBeenCalledOnce()
  db.close()
})
