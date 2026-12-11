import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Env } from "../worker/index"
import { applyPriorityForm, parsePriorityForm } from "../worker/priority-form"
import { processWhatsAppJob } from "../worker/whatsapp"
import { createFinancingOffer, registerFinancingRequest } from "../worker/financing-request"

const form = `Olá! Gostaria de saber mais sobre as scooters da GOO.
Nome: Cliente Exemplo
Telefone: 31999999999
Modelo de interesse: TERA
Forma de pagamento: Financiamento
Nome limpo (autodeclarado): Sim
Bom score (autodeclarado): Sim
Prazo de compra: O quanto antes.`

function setup(text = form, enabled = true) {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','GoO','goo'),('other','Outra','other');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at) VALUES('sub','org','active','scale',datetime('now','+30 days'));
    INSERT INTO contacts(id,organization_id,phone_e164) VALUES('contact','org','15551234567');
    INSERT INTO integrations(id,organization_id,provider) VALUES('integration','org','meta_whatsapp');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id) VALUES('conv','org','contact','integration');
    INSERT INTO leads(id,organization_id,contact_id) VALUES('lead','org','contact');
  `)
  db.prepare("INSERT INTO priority_form_settings(organization_id,enabled) VALUES('org',?)").run(enabled ? 1 : 0)
  db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,content_available)
    VALUES('message','org','conv','inbound','inbound','text',?,'received',1)`).run(text)
  type Statement = {
    sql: string
    args: unknown[]
    bind: (...args: unknown[]) => Statement
    first: () => Promise<unknown>
    all: () => Promise<{ results: unknown[] }>
    run: () => Promise<{ meta: { changes: number } }>
  }
  const env = {
    DB: {
      prepare(sql: string) {
        const stmt: Statement = {
          sql, args: [],
          bind(...args) { this.args = args; return this },
          async first() { return db.prepare(this.sql).get(...this.args as never[]) ?? null },
          async all() { return { results: db.prepare(this.sql).all(...this.args as never[]) } },
          async run() { return { meta: { changes: Number(db.prepare(this.sql).run(...this.args as never[]).changes) } } },
        }
        return stmt
      },
      async batch(statements: Statement[]) {
        db.exec("BEGIN")
        try {
          for (const statement of statements) db.prepare(statement.sql).run(...statement.args as never[])
          db.exec("COMMIT")
        } catch (error) {
          db.exec("ROLLBACK")
          throw error
        }
      },
    },
  } as unknown as Env
  return { db, env }
}

describe("formulário prioritário", () => {
  it("reconhece somente o formulário completo e as respostas desejadas", () => {
    expect(parsePriorityForm(form)).toEqual({ model: "TERA", timeline: "O quanto antes" })
    for (const invalid of [
      form.replace("Nome limpo (autodeclarado): Sim", "Nome limpo (autodeclarado): Não"),
      form.replace("Bom score (autodeclarado): Sim", "Bom score (autodeclarado): Não sei"),
      form.replace("Financiamento", "À vista"),
      form.replace("O quanto antes", "Daqui a seis meses"),
      form.replace("Modelo de interesse: TERA", "Modelo de interesse:"),
      form.replace("Telefone: 31999999999", "Telefone: 12"),
      `${form}\nBom score (autodeclarado): Não`,
    ]) expect(parsePriorityForm(invalid)).toBeNull()
  })

  it("marca quente e avisa sem pausar a IA; repetição não recria aviso", async () => {
    const { db, env } = setup()
    await applyPriorityForm(env, "org", "conv", "inbound")
    expect(db.prepare("SELECT status,ai_score,product_interest,payment_method,purchase_timeline,ai_summary FROM leads").get())
      .toMatchObject({ status: "hot", ai_score: 70, product_interest: "TERA", payment_method: "Financiamento",
        purchase_timeline: "O quanto antes", ai_summary: expect.stringContaining("autodeclarados") })
    expect(db.prepare("SELECT priority,ai_state,human_requested_at FROM conversations").get())
      .toMatchObject({ priority: 1, ai_state: "IA_ATIVA", human_requested_at: expect.any(String) })
    db.exec("UPDATE conversations SET human_requested_at=NULL,priority=0; UPDATE leads SET status='qualified'")
    await applyPriorityForm(env, "org", "conv", "inbound")
    expect(db.prepare("SELECT priority,human_requested_at FROM conversations").get()).toMatchObject({ priority: 0, human_requested_at: null })
    expect(db.prepare("SELECT status FROM leads").get()).toMatchObject({ status: "qualified" })
    db.close()
  })

  it("processa o formulário pelo job real mesmo sem chave da IA", async () => {
    const { db, env } = setup()
    db.exec("INSERT INTO whatsapp_processing_jobs(id,organization_id,conversation_id,inbound_external_id) VALUES('job','org','conv','inbound')")
    await processWhatsAppJob(env, "job")
    expect(db.prepare("SELECT status FROM whatsapp_processing_jobs WHERE id='job'").get()).toMatchObject({ status: "completed" })
    expect(db.prepare("SELECT status FROM leads").get()).toMatchObject({ status: "hot" })
    expect(db.prepare("SELECT human_requested_at AS requested FROM conversations").get()).toMatchObject({ requested: expect.any(String) })
    db.close()
  })

  it("não atua em outra empresa, regra desativada, mensagem posterior ou pendência financeira", async () => {
    for (const variant of ["other", "disabled", "later", "pending", "manual"]) {
      const { db, env } = setup(form, variant !== "disabled")
      if (variant === "later") db.exec("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,created_at) VALUES('earlier','org','conv','earlier','inbound','text','oi','received','2000-01-01')")
      if (variant === "pending") db.exec("UPDATE leads SET financial_pending=1")
      if (variant === "manual") db.exec("INSERT INTO users(id,email,name,password_hash,password_salt) VALUES('agent','agent@example.test','A','h','s'); INSERT INTO lead_status_history(id,organization_id,lead_id,from_status,to_status,changed_by) VALUES('history','org','lead','new','qualified','agent')")
      await applyPriorityForm(env, variant === "other" ? "other" : "org", "conv", "inbound")
      expect(db.prepare("SELECT status FROM leads").get()).toMatchObject({ status: "new" })
      expect(db.prepare("SELECT COUNT(*) count FROM priority_form_events").get()).toMatchObject({ count: 0 })
      db.close()
    }
  })

  it.each([["hot", 1], ["qualified", 0]] as const)(
    "registra o clique, avisa equipe e aplica prioridade apenas ao lead %s",
    async (status, expectedPriority) => {
      const { db, env } = setup()
      db.prepare("UPDATE leads SET status=?").run(status)
      const id = await createFinancingOffer(env, "org", "conv", "inbound", true)
      expect(await createFinancingOffer(env, "org", "conv", "inbound", true)).toBe(id)
      db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json)
        VALUES('click','org','conv','click','inbound','interactive','Pedir simulação','received',?)`)
        .run(JSON.stringify({ interactive_reply_id: id }))
      expect(await registerFinancingRequest(env, "org", "conv", "click")).toBe(true)
      expect(db.prepare("SELECT priority FROM financing_requests").get()).toMatchObject({ priority: expectedPriority })
      expect(db.prepare("SELECT priority,human_requested_at,ai_state FROM conversations").get())
        .toMatchObject({ priority: expectedPriority, human_requested_at: expect.any(String), ai_state: "IA_ATIVA" })
      expect(db.prepare("SELECT next_action FROM leads").get()).toMatchObject({ next_action: "Pedido de simulação de financiamento" })
      db.exec("UPDATE conversations SET human_requested_at=NULL,priority=0")
      expect(await registerFinancingRequest(env, "org", "conv", "click")).toBe(true)
      expect(db.prepare("SELECT priority,human_requested_at FROM conversations").get()).toMatchObject({ priority: 0, human_requested_at: null })
      expect(await registerFinancingRequest(env, "other", "conv", "click")).toBe(false)
      db.close()
    },
  )

  it("não aceita um botão que não pertença à conversa", async () => {
    const { db, env } = setup()
    db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json)
      VALUES('click','org','conv','click','inbound','interactive','Pedir simulação','received',?)`)
      .run(JSON.stringify({ interactive_reply_id: "finance_inexistente" }))
    await expect(registerFinancingRequest(env, "org", "conv", "click")).rejects.toThrow("não reconhecida")
    expect(db.prepare("SELECT COUNT(*) count FROM financing_requests").get()).toMatchObject({ count: 0 })
    db.close()
  })
})
