import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../worker/index"
import { createMenuTemplate } from "../worker/menu-template"
import { processMenuAutomationTimeouts, runMenuAutomation } from "../worker/menu-automation"
import { sendText } from "../worker/whatsapp"

vi.mock("../worker/whatsapp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/whatsapp")>()
  return { ...actual, sendText: vi.fn() }
})

afterEach(() => vi.clearAllMocks())

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Goo','goo');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at) VALUES('sub','org','active','scale',datetime('now','+30 days'));
    INSERT INTO users(id,email,name,password_hash,password_salt) VALUES('admin','admin@example.com','Admin','hash','salt');
    INSERT INTO organization_members(organization_id,user_id,role) VALUES('org','admin','admin');
    INSERT INTO contacts(id,organization_id,phone_e164,name) VALUES('contact','org','15551234567','Cliente');
    INSERT INTO integrations(id,organization_id,provider) VALUES('integration','org','meta_whatsapp');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id) VALUES('conversation','org','contact','integration');
    INSERT INTO leads(id,organization_id,contact_id,status) VALUES('lead','org','contact','new');
    INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status)
      VALUES('old','org','conversation','before-publish','inbound','text','Mensagem antiga','received');
  `)
  const env = {
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          sql,
          args,
          bind(...values: unknown[]) { args = values; this.args = values; return this },
          async first() { return db.prepare(sql).get(...args as never[]) ?? null },
          async all() { return { results: db.prepare(sql).all(...args as never[]) } },
          async run() {
            const result = db.prepare(sql).run(...args as never[])
            return { meta: { changes: Number(result.changes) } }
          },
        }
      },
      async batch(statements: Array<{ sql: string; args: unknown[] }>) {
        return statements.map(({ sql, args }) => {
          const result = db.prepare(sql).run(...args as never[])
          return { meta: { changes: Number(result.changes) } }
        })
      },
    },
  } as unknown as Env
  const definition = JSON.stringify(createMenuTemplate(true))
  db.prepare(
    `INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json)
     VALUES('menu','org','Menus Goo','active',?,?)`,
  ).run(definition, definition)

  const mockedSend = vi.mocked(sendText)
  mockedSend.mockImplementation(async (_env, _sender, _conversationId, _text, options) => {
    if (options?.beforeSend && !await options.beforeSend("outbound")) {
      return new Response(JSON.stringify({ error: "conversation changed" }), { status: 409 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 201 })
  })

  return { db, env, mockedSend }
}

function addInbound(db: DatabaseSync, id: string, externalId: string, body: string) {
  db.prepare(
    `INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status)
     VALUES(?, 'org','conversation',?,'inbound','text',?,'received')`,
  ).run(id, externalId, body)
  db.prepare("UPDATE conversations SET status='open',last_message_at=CURRENT_TIMESTAMP WHERE id='conversation'").run()
}

describe("sessões de atendimento por menus", () => {
  it("encerra por inatividade e reinicia pelo boas-vindas para contatos antigos", async () => {
    const { db, env, mockedSend } = setup()
    addInbound(db, "new", "after-publish", "Oi")

    await runMenuAutomation(env, "org", "conversation", "after-publish")
    expect(mockedSend.mock.calls[0]?.[3]).toContain("Bem-vindo à Goo Elétricos")
    expect(db.prepare("SELECT status FROM menu_automation_sessions").get()).toMatchObject({ status: "active" })

    db.prepare("UPDATE menu_automation_sessions SET expires_at=datetime('now','-1 minute')").run()
    await processMenuAutomationTimeouts(env)
    expect(mockedSend.mock.calls[1]?.[3]).toContain("Como não tivemos retorno")
    expect(db.prepare("SELECT status FROM menu_automation_sessions").get()).toMatchObject({ status: "closed" })
    expect(db.prepare("SELECT status FROM conversations").get()).toMatchObject({ status: "resolved" })

    addInbound(db, "return", "return-after-close", "Bom dia")
    await runMenuAutomation(env, "org", "conversation", "return-after-close")
    expect(mockedSend.mock.calls[2]?.[3]).toContain("Bem-vindo à Goo Elétricos")
    expect(db.prepare("SELECT status,inbound_external_id FROM menu_automation_sessions").get())
      .toMatchObject({ status: "active", inbound_external_id: "return-after-close" })
    db.close()
  })

  it("reinicia pelo boas-vindas se a pessoa voltar depois do prazo antes do cron encerrar", async () => {
    const { db, env, mockedSend } = setup()
    addInbound(db, "first", "first-after-publish", "Oi")
    await runMenuAutomation(env, "org", "conversation", "first-after-publish")
    db.prepare("UPDATE menu_automation_sessions SET expires_at=datetime('now','-1 minute')").run()

    addInbound(db, "return", "return-before-cron", "Olá novamente")
    await runMenuAutomation(env, "org", "conversation", "return-before-cron")
    await processMenuAutomationTimeouts(env)

    expect(mockedSend.mock.calls.filter((call) => String(call[3]).includes("Como não tivemos retorno"))).toHaveLength(0)
    expect(mockedSend.mock.calls.filter((call) => String(call[3]).includes("Bem-vindo à Goo Elétricos"))).toHaveLength(2)
    expect(db.prepare("SELECT status FROM conversations").get()).toMatchObject({ status: "open" })
    db.close()
  })

  it("fecha imediatamente quando a pessoa escolhe encerrar atendimento", async () => {
    const { db, env, mockedSend } = setup()
    addInbound(db, "first", "start", "Oi")
    await runMenuAutomation(env, "org", "conversation", "start")
    addInbound(db, "finish", "finish", "Encerrar atendimento")
    db.prepare(
      "UPDATE messages SET type='interactive',context_json=? WHERE external_id='finish'",
    ).run(JSON.stringify({ interactive_reply_id: "menu-fim" }))

    await runMenuAutomation(env, "org", "conversation", "finish")
    expect(mockedSend.mock.calls.at(-1)?.[3]).toContain("Atendimento encerrado")
    expect(db.prepare("SELECT status FROM menu_automation_sessions").get()).toMatchObject({ status: "closed" })
    expect(db.prepare("SELECT status FROM conversations").get()).toMatchObject({ status: "resolved" })
    db.close()
  })

  it("solicita os dados da simulação e interrompe os menus ao encaminhar para a equipe", async () => {
    const { db, env, mockedSend } = setup()
    addInbound(db, "first", "start", "Oi")
    await runMenuAutomation(env, "org", "conversation", "start")
    addInbound(db, "simulation", "simulation", "Atendo aos critérios")
    db.prepare(
      "UPDATE messages SET type='interactive',context_json=? WHERE external_id='simulation'",
    ).run(JSON.stringify({ interactive_reply_id: "menu-simulacao" }))

    await runMenuAutomation(env, "org", "conversation", "simulation")

    const message = String(mockedSend.mock.calls.at(-1)?.[3])
    expect(message).toContain("responda a esta mensagem com os dados abaixo")
    expect(message).toContain("Nome completo:\nCPF:\nCelular com DDD:\nE-mail:\nCEP:\nData de nascimento:\nRenda:")
    expect(message).toContain("Se você chamou fora desse horário, aguarde até o próximo período de atendimento")
    expect(db.prepare("SELECT status FROM menu_automation_sessions").get()).toMatchObject({ status: "handed_off" })
    expect(db.prepare("SELECT ai_state FROM conversations").get()).toMatchObject({ ai_state: "HUMANO" })

    const sentCount = mockedSend.mock.calls.length
    addInbound(db, "follow-up", "after-handoff", "Oi")
    await runMenuAutomation(env, "org", "conversation", "after-handoff")
    expect(mockedSend.mock.calls).toHaveLength(sentCount)
    db.close()
  })
})
