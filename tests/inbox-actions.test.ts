import { createMenuTemplate } from "../worker/menu-template"
import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env, Session } from "../worker/index"
import { encryptToken, handleMetaPayload, processWhatsAppJob, sendText, whatsappRoutes } from "../worker/whatsapp"
import { createFinancingOffer } from "../worker/financing-request"
import { classifyLead, startPrivateFinancingHandoff } from "../worker/ai"

afterEach(() => vi.unstubAllGlobals())

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Loja','loja');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at) VALUES('sub','org','active','scale',datetime('now','+30 days'));
    INSERT INTO users(id,email,name,password_hash,password_salt) VALUES('user','user@example.test','Usuário','hash','salt');
    INSERT INTO contacts(id,organization_id,phone_e164) VALUES('contact','org','15551234567');
    INSERT INTO integrations(id,organization_id,provider,status,phone_number_id,external_account_id) VALUES('integration','org','meta_whatsapp','connected','98765','12345');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id) VALUES('conv','org','contact','integration');
    INSERT INTO leads(id,organization_id,contact_id) VALUES('lead','org','contact');
    INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,external_created_at,content_available)
      VALUES('message','org','conv','wamid','inbound','text','Olá','received',strftime('%Y-%m-%dT%H:%M:%fZ','now'),1);
  `)
  const adapter = {
    prepare(sql: string) {
      let args: unknown[] = []
      return {
        bind(...values: unknown[]) { args = values; return this },
        async first() { return db.prepare(sql).get(...args as never[]) ?? null },
        async all() { return { results: db.prepare(sql).all(...args as never[]) } },
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args as never[]).changes) } } },
      }
    },
    async batch(items: Array<{ run: () => Promise<unknown> }>) {
      const results = []
      for (const item of items) results.push(await item.run())
      return results
    },
  }
  const env = {
    DB: adapter,
    APP_ORIGIN: "https://example.test",
  } as unknown as Env
  const call = (
    path: string,
    method: string,
    role: Session["role"] = "admin",
    organizationId = "org",
    body?: unknown,
  ) => {
    const url = new URL(`https://example.com${path}`)
    return whatsappRoutes(
      new Request(url, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      url,
      { userId: "user", organizationId, role },
    )
  }
  return { db, env, call }
}

describe("ações da caixa de entrada", () => {
  it("permite resposta humana no Pro, mas bloqueia IA e fluxos mesmo com jobs pendentes", async () => {
    const { db, env, call } = setup()
    db.exec("UPDATE subscriptions SET plan='pro' WHERE organization_id='org'")
    db.exec("INSERT INTO whatsapp_processing_jobs(id,organization_id,conversation_id,inbound_external_id) VALUES('blocked','org','conv','wamid')")
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    env.GRAPH_API_BASE = "https://graph.example.test"
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'").run(await encryptToken(env, "test-token"))
    const fetchMock = vi.fn(async () => Response.json({ messages: [{ id: "wamid.manual" }] }))
    vi.stubGlobal("fetch", fetchMock)
    await processWhatsAppJob(env, "blocked")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.prepare("SELECT status FROM whatsapp_processing_jobs WHERE id='blocked'").get()).toMatchObject({ status: "completed" })
    expect((await sendText(env, { userId: "", organizationId: "org", role: "ai" }, "conv", "Teste")).status).toBe(403)
    expect((await call("/api/conversations/conv/assignment", "POST", "admin", "org", { assignedTo: null }))?.status).toBe(403)
    expect((await sendText(env, { userId: "user", organizationId: "org", role: "admin" }, "conv", "Resposta humana")).status).toBe(201)
    expect(fetchMock).toHaveBeenCalledOnce()
    db.close()
  })

  it("não envia pelo WhatsApp enquanto a equipe excede o limite do Pro", async () => {
    const { db, env } = setup()
    db.exec(`
      UPDATE subscriptions SET plan='pro' WHERE organization_id='org';
      INSERT INTO users(id,email,name,password_hash,password_salt) VALUES
        ('u2','u2@example.test','Dois','h','s'),('u3','u3@example.test','Três','h','s'),
        ('u4','u4@example.test','Quatro','h','s');
      INSERT INTO organization_members(organization_id,user_id,role) VALUES
        ('org','user','admin'),('org','u2','agent'),('org','u3','agent'),('org','u4','agent');
    `)
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const response = await sendText(env, { userId: "user", organizationId: "org", role: "admin" }, "conv", "Mensagem")
    expect(response.status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })

  it("avisa a equipe e pausa antes de pedir dados; protege mensagens seguintes e bloqueia a retomada da IA", async () => {
    const { db, env, call } = setup()
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    env.GRAPH_API_BASE = "https://graph.example.test"
    env.OPENAI_API_KEY = "test"
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'")
      .run(await encryptToken(env, "test-token"))
    db.prepare("UPDATE messages SET external_created_at=? WHERE id='message'").run(new Date(Date.now() - 2000).toISOString())
    const fetchMock = vi.fn(async () => {
      expect(db.prepare("SELECT ai_state,human_requested_at,financing_private_inbound_id FROM conversations WHERE id='conv'").get())
        .toMatchObject({ ai_state: "HUMANO", human_requested_at: expect.any(String), financing_private_inbound_id: "wamid" })
      return new Response(JSON.stringify({ messages: [{ id: "wamid.request" }] }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)
    expect(await startPrivateFinancingHandoff(env, "org", "conv", "wamid")).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT body FROM messages WHERE ai_reply_key='ai:wamid:financing-data'").get())
      .toMatchObject({ body: expect.stringContaining("CPF") })
    db.exec(`
      INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,content_available)
        VALUES('private','org','conv','private-ext','inbound','text','dados privados','received',1);
      INSERT INTO whatsapp_processing_jobs(id,organization_id,conversation_id,inbound_external_id)
        VALUES('private-job','org','conv','private-ext');
    `)
    await processWhatsAppJob(env, "private-job")
    await classifyLead(env, "org", "conv", "private-ext")
    expect(db.prepare("SELECT status FROM whatsapp_processing_jobs WHERE id='private-job'").get()).toMatchObject({ status: "completed" })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect((await call("/api/conversations/conv/assignment", "POST", "agent", "org", { assignedTo: null }))?.status).toBe(409)
    expect((await sendText(env, { userId: "", organizationId: "org", role: "ai" }, "conv", "Resposta automática")).status).toBe(409)
    expect(db.prepare("SELECT ai_state FROM conversations WHERE id='conv'").get()).toMatchObject({ ai_state: "HUMANO" })
    db.close()
  })

  it("mantém a conversa protegida e o aviso se falhar o envio do pedido de dados", async () => {
    const { db, env } = setup()
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'")
      .run(await encryptToken(env, "test-token"))
    db.prepare("UPDATE messages SET external_created_at=? WHERE id='message'").run(new Date().toISOString())
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Falha", { status: 500 })))
    await expect(startPrivateFinancingHandoff(env, "org", "conv", "wamid")).rejects.toThrow("falhou")
    expect(db.prepare("SELECT ai_state,human_requested_at,financing_private_inbound_id FROM conversations WHERE id='conv'").get())
      .toMatchObject({ ai_state: "HUMANO", human_requested_at: expect.any(String), financing_private_inbound_id: "wamid" })
    db.close()
  })

  it("não pede dados se chegar nova mensagem enquanto a equipe é notificada", async () => {
    const { db, env } = setup()
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    env.RESEND_API_KEY = "test"
    env.EMAIL_FROM = "Equipe <team@example.test>"
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'")
      .run(await encryptToken(env, "test-token"))
    db.exec("INSERT INTO organization_members(organization_id,user_id,role) VALUES('org','user','admin')")
    db.prepare("UPDATE messages SET external_created_at=? WHERE id='message'").run(new Date(Date.now() - 2000).toISOString())
    const fetchMock = vi.fn(async () => {
      db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,content_available,external_created_at)
        VALUES('new-private','org','conv','new-private-ext','inbound','text','dados privados','received',1,?)`)
        .run(new Date(Date.now() - 1000).toISOString())
      return new Response("{}", { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)
    await expect(startPrivateFinancingHandoff(env, "org", "conv", "wamid")).rejects.toThrow("falhou")
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT ai_state,financing_private_inbound_id FROM conversations WHERE id='conv'").get())
      .toMatchObject({ ai_state: "HUMANO", financing_private_inbound_id: "wamid" })
    expect(db.prepare("SELECT status,error_code FROM messages WHERE ai_reply_key='ai:wamid:financing-data'").get())
      .toMatchObject({ status: "failed", error_code: "conversation_changed" })
    db.close()
  })

  it("não chama a Meta se a conversa mudar antes de uma retomada", async () => {
    const { db, env } = setup()
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'")
      .run(await encryptToken(env, "test-token"))
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const response = await sendText(env, { userId: "", organizationId: "org", role: "ai" }, "conv", "Posso ajudar?", {
      aiReplyKey: "followup-test", beforeSend: async () => false,
    })
    expect(response.status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.prepare("SELECT status,error_code FROM messages WHERE ai_reply_key='followup-test'").get())
      .toMatchObject({ status: "failed", error_code: "conversation_changed" })
    db.close()
  })

  it("localiza a conversa mais recente de um lead mesmo fora das 200 primeiras, sem cruzar empresas", async () => {
    const { db, call } = setup()
    db.exec(`
      INSERT INTO organizations(id,name,slug) VALUES('other','Outra','outra');
      INSERT INTO integrations(id,organization_id,provider,status,phone_number_id,external_account_id)
        VALUES('integration-2','org','meta_whatsapp','connected','98766','12346');
      UPDATE conversations SET last_message_at='2020-01-01 00:00:00' WHERE id='conv';
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,last_message_at)
        VALUES('newer','org','contact','integration-2','2021-01-01 00:00:00');
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
        INSERT INTO contacts(id,organization_id,phone_e164)
        SELECT 'bulk-contact-'||i,'org','9'||i FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
        INSERT INTO conversations(id,organization_id,contact_id,integration_id,priority,last_message_at)
        SELECT 'bulk-conversation-'||i,'org','bulk-contact-'||i,'integration',1,'2022-01-01 00:00:00' FROM n;
    `)
    const all = await (await call("/api/conversations", "GET"))!.json()
    expect(all.results).toHaveLength(200)
    expect(all.results.some((item: { id: string }) => item.id === "newer")).toBe(false)
    const targeted = await (await call("/api/conversations?leadId=lead", "GET"))!.json()
    expect(targeted.results).toEqual([expect.objectContaining({ id: "newer", leadId: "lead" })])
    expect(await (await call("/api/conversations?conversationId=conv", "GET"))!.json())
      .toMatchObject({ results: [{ id: "conv", leadId: "lead" }] })
    expect(await (await call("/api/conversations?conversationId=conv", "GET", "admin", "other"))!.json())
      .toMatchObject({ results: [] })
    expect(await (await call("/api/conversations?leadId=lead", "GET", "admin", "other"))!.json())
      .toMatchObject({ results: [] })
    expect(await (await call("/api/conversations?leadId=missing", "GET"))!.json())
      .toMatchObject({ results: [] })
    expect((await call("/api/conversations?leadId=", "GET"))?.status).toBe(400)
    expect((await call("/api/conversations?conversationId=", "GET"))?.status).toBe(400)
    expect((await call("/api/conversations?leadId=lead&conversationId=conv", "GET"))?.status).toBe(400)
    db.close()
  })

  it("ordena as conversas pela última mensagem, sem privilegiar avisos, prioridade ou status", async () => {
    const { db, call } = setup()
    db.exec(`
      UPDATE conversations SET last_message_at='2026-01-01T10:00:00.000Z',priority=1,human_requested_at=CURRENT_TIMESTAMP;
      UPDATE leads SET status='hot';
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('new-contact','org','15551234568'),('mid-contact','org','15551234569');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,last_message_at) VALUES
        ('new','org','new-contact','integration','2026-01-01 12:00:00'),
        ('mid','org','mid-contact','integration','2026-01-01T11:00:00.000Z');
    `)
    const result = await (await call("/api/conversations", "GET"))!.json()
    expect(result.results.map((item: { id: string }) => item.id)).toEqual(["new", "mid", "conv"])
    db.close()
  })

  it("envia botão de simulação e registra clique real sem pausar IA", async () => {
    const { db, env } = setup()
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    env.GRAPH_API_BASE = "https://graph.example.test"
    const token = await encryptToken(env, "test-token")
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'").run(token)
    db.exec("UPDATE leads SET status='hot'; UPDATE contacts SET phone_e164='+15551234567' WHERE id='contact'")
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: "wamid.offer" }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: "wamid.confirm" }] }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const id = await createFinancingOffer(env, "org", "conv", "wamid", true)
    const response = await sendText(env, { userId: "", organizationId: "org", role: "ai" }, "conv", "Deseja registrar o pedido?", {
      financingButtonId: id, aiReplyKey: "finance-offer",
    })
    expect(response.status).toBe(201)
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
      type: "interactive", interactive: { type: "button", action: { buttons: [{ reply: { id, title: "Pedir simulação" } }] } },
    })
    const jobs: Promise<unknown>[] = []
    await handleMetaPayload(env, {
      object: "whatsapp_business_account",
      entry: [{ id: "12345", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "98765" },
        messages: [{ id: "wamid.finance-click", from: "15551234567", type: "interactive",
          interactive: { type: "button_reply", button_reply: { id, title: "Pedir simulação" } },
          timestamp: String(Math.floor(Date.now() / 1000)) }],
      } }] }],
    }, "finance-click-hash", (job) => { jobs.push(job) })
    await Promise.all(jobs)
    expect(db.prepare("SELECT priority FROM financing_requests").get()).toMatchObject({ priority: 1 })
    expect(db.prepare("SELECT priority,human_requested_at,ai_state FROM conversations").get())
      .toMatchObject({ priority: 1, human_requested_at: expect.any(String), ai_state: "IA_ATIVA" })
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).text.body).toContain("pedido de simulação")
    db.close()
  })

  it("envia o menu interativo pela API e não repete o mesmo envio", async () => {
    const { db, env } = setup()
    env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
    env.GRAPH_API_BASE = "https://graph.example.test"
    const token = await encryptToken(env, "test-token")
    db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'").run(token)
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ messages: [{ id: "wamid.menu" }] }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const auth: Session = { userId: "", organizationId: "org", role: "ai" }
    const options = { aiReplyKey: "menu-key", list: { button: "Ver opções", rows: [{ id: "goo-modelos", title: "Conhecer modelos" }] } }
    expect((await sendText(env, auth, "conv", "Como posso ajudar?", options)).status).toBe(201)
    const request = fetchMock.mock.calls[0]!
    expect(JSON.parse(String(request[1]?.body))).toMatchObject({
      type: "interactive",
      interactive: { type: "list", body: { text: "Como posso ajudar?" }, action: { button: "Ver opções", sections: [{ rows: options.list.rows }] } },
    })
    expect((await sendText(env, auth, "conv", "Como posso ajudar?", options)).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledOnce()
    db.close()
  })

  it("preserva o identificador de uma resposta de lista para o fluxo", async () => {
    const { db, env } = setup()
    const jobs: Promise<unknown>[] = []
    await handleMetaPayload(env, {
      object: "whatsapp_business_account",
      entry: [{ id: "12345", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "98765" },
        messages: [{ id: "wamid.choice", from: "15551234567", type: "interactive",
          interactive: { type: "list_reply", list_reply: { id: "goo-modelos", title: "Conhecer modelos" } },
          timestamp: String(Math.floor(Date.now() / 1000)) }],
      } }] }],
    }, "menu-choice-hash", (job) => { jobs.push(job) })
    await Promise.all(jobs)
    const row = db.prepare("SELECT body,context_json FROM messages WHERE external_id='wamid.choice'").get() as { body: string; context_json: string }
    expect(row.body).toBe("Conhecer modelos")
    expect(JSON.parse(row.context_json)).toMatchObject({ interactive_reply_id: "goo-modelos" })
    db.close()
  })
  it("grava mensagem indisponível e código da Meta no banco", async () => {
    const { db, env, call } = setup()
    const jobs: Promise<unknown>[] = []
    const after = vi.fn((job: Promise<unknown>) => { jobs.push(job) })
    db.exec("UPDATE contacts SET phone_e164='+15551234567' WHERE id='contact'")
    db.exec("DELETE FROM messages")
    await handleMetaPayload(env, {
      object: "whatsapp_business_account",
      entry: [{ id: "12345", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "98765" },
        messages: [{ id: "wamid.indisponivel", from: "15551234567", type: "unsupported",
          errors: [{ code: 131060 }], timestamp: String(Math.floor(Date.now() / 1000)) }],
      } }] }],
    }, "unsupported-hash", after)
    expect(db.prepare("SELECT body,error_code,type,direction,status FROM messages WHERE external_id=?").get("wamid.indisponivel")).toMatchObject({
      body: "[A Meta não compartilhou o conteúdo desta mensagem com o AV Flow. Abra o WhatsApp Business para lê-la; a Meta não enviará esse conteúdo novamente.]", error_code: "131060",
      type: "unsupported", direction: "inbound", status: "received",
    })
    expect(db.prepare("SELECT unread_count FROM conversations WHERE id='conv'").get()).toMatchObject({ unread_count: 1 })
    expect(await (await call("/api/conversations/conv/messages", "GET"))?.json()).toMatchObject({
      windowOpen: true,
    })
    expect(after).toHaveBeenCalledOnce()
    expect(
      db
        .prepare("SELECT inbound_external_id FROM whatsapp_processing_jobs")
        .get(),
    ).toMatchObject({ inbound_external_id: "wamid.indisponivel" })
    db.exec("UPDATE messages SET body='[Mensagem não suportada]' WHERE external_id='wamid.indisponivel'")
    const list = await call("/api/conversations", "GET")
    expect(await list?.json()).toMatchObject({
      results: [
        {
          preview: "[Mensagem não suportada]",
          previewType: "unsupported",
          aiState: "IA_ATIVA",
        },
      ],
    })
    await Promise.all(jobs)
    db.close()
  })

  it("retorna o diagnóstico da integração sem colisão no nome da tabela messages", async () => {
    const { db, call } = setup()

    const response = await call("/api/integrations/whatsapp", "GET")

    expect(response?.status).toBe(200)
    expect(await response?.json()).toMatchObject({
      diagnostics: {
        unavailableMessages24h: 0,
        adReferralMessages24h: 0,
        failedSends24h: 0,
      },
    })
    db.close()
  })

  it("expõe quando a IA está pausada na lista de conversas", async () => {
    const { db, call } = setup()
    db.exec("UPDATE conversations SET ai_state='HUMANO' WHERE id='conv'")

    const response = await call("/api/conversations", "GET")

    expect(await response?.json()).toMatchObject({
      results: [{
        aiState: "HUMANO",
        leadId: "lead",
        leadStatus: "new",
        productInterest: null,
        nextAction: null,
        followUpAt: null,
      }],
    })
    db.close()
  })

  it("marca prioridade, exibe a etiqueta e ordena a conversa acima das demais", async () => {
    const { db, call } = setup()
    db.exec(`
      INSERT INTO contacts(id,organization_id,phone_e164)
        VALUES('priority-contact','org','15559876543');
      INSERT INTO conversations(
        id,organization_id,contact_id,integration_id,last_message_at
      ) VALUES(
        'priority-conv','org','priority-contact','integration','2020-01-01T00:00:00.000Z'
      );
    `)

    const response = await call(
      "/api/conversations/priority-conv/priority",
      "POST",
      "admin",
      "org",
      { priority: true },
    )
    expect(response?.status).toBe(200)
    expect(await response?.json()).toMatchObject({ ok: true, priority: true })
    expect(
      db
        .prepare("SELECT priority FROM conversations WHERE id='priority-conv'")
        .get(),
    ).toMatchObject({ priority: 1 })

    const list = await call("/api/conversations", "GET")
    expect(await list?.json()).toMatchObject({
      results: [
        { id: "priority-conv", priority: 1 },
        { id: "conv", priority: 0 },
      ],
    })

    const cleared = await call(
      "/api/conversations/priority-conv/priority",
      "POST",
      "admin",
      "org",
      { priority: false },
    )
    expect(await cleared?.json()).toMatchObject({ ok: true, priority: false })
    expect(
      db
        .prepare("SELECT priority FROM conversations WHERE id='priority-conv'")
        .get(),
    ).toMatchObject({ priority: 0 })
    db.close()
  })

  it("permite excluir conversa com mensagem enfileirada antiga", async () => {
    const { db, call } = setup()
    db.exec(`
      UPDATE messages SET direction='outbound',status='queued',created_at=datetime('now','-10 minutes')
        WHERE id='message';
    `)

    const response = await call("/api/conversations/conv", "DELETE")

    expect(response?.status).toBe(200)
    expect(db.prepare("SELECT id FROM conversations WHERE id='conv'").get()).toBeUndefined()
    db.close()
  })

  it("impede excluir conversa enquanto envio ou resposta da IA está ativo", async () => {
    const { db, call } = setup()
    db.exec(`
      UPDATE messages SET direction='outbound',status='queued',created_at=CURRENT_TIMESTAMP
        WHERE id='message';
    `)

    const queuedResponse = await call("/api/conversations/conv", "DELETE")
    expect(queuedResponse?.status).toBe(409)

    db.exec(`
      UPDATE messages SET status='received' WHERE id='message';
      UPDATE conversations SET ai_reply_lock='active',ai_reply_lock_until=datetime('now','+1 minute')
        WHERE id='conv';
    `)
    const aiResponse = await call("/api/conversations/conv", "DELETE")
    expect(aiResponse?.status).toBe(409)
    db.close()
  })

  it("mantém os avisos e status sem alterar a ordem por atividade", async () => {
    const { db, call } = setup()
    db.exec(`
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('new-contact','org','15559876543');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,last_message_at)
        VALUES('new-conv','org','new-contact','integration','2026-11-18T15:00:00.000Z');
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('hot-contact','org','15551112222');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,last_message_at)
        VALUES('hot-conv','org','hot-contact','integration','2026-11-18T13:00:00.000Z');
      INSERT INTO leads(id,organization_id,contact_id,status,ai_score)
        VALUES('hot-lead','org','hot-contact','hot',85);
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('old-contact','org','15553334444');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,last_message_at)
        VALUES('old-conv','org','old-contact','integration','2026-11-18T12:00:00.000Z');
      UPDATE conversations
        SET last_message_at='2026-11-18T14:00:00.000Z',human_requested_at='2026-11-18T14:00:00.000Z'
        WHERE id='conv';
    `)

    const response = await call("/api/conversations", "GET")

    expect(await response?.json()).toMatchObject({
      results: [
        { id: "new-conv" },
        { id: "conv", humanRequestedAt: "2026-11-18T14:00:00.000Z" },
        { id: "hot-conv", leadStatus: "hot" },
        { id: "old-conv" },
      ],
    })
    db.close()
  })

  it("aplica edições e exclusões do cliente na mensagem original", async () => {
    const { db, env } = setup()

    await handleMetaPayload(
      env,
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "12345",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "98765" },
                  messages: [
                    {
                      id: "wamid.edit-event",
                      from: "15551234567",
                      type: "edit",
                      edit: {
                        original_message_id: "wamid",
                        message: {
                          type: "text",
                          text: { body: "Texto editado" },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      "customer-edit-hash",
    )
    expect(
      db
        .prepare("SELECT body,direction,content_available FROM messages WHERE external_id='wamid'")
        .get(),
    ).toMatchObject({
      body: "Texto editado",
      direction: "inbound",
      content_available: 1,
    })
    expect(db.prepare("SELECT count(*) n FROM messages").get()).toMatchObject({
      n: 1,
    })

    await handleMetaPayload(
      env,
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "12345",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "98765" },
                  messages: [
                    {
                      id: "wamid.revoke-event",
                      from: "15551234567",
                      type: "revoke",
                      revoke: { original_message_id: "wamid" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      "customer-revoke-hash",
    )
    expect(
      db
        .prepare("SELECT body,content_available FROM messages WHERE external_id='wamid'")
        .get(),
    ).toMatchObject({
      body: "[Mensagem apagada no WhatsApp Business.]",
      content_available: 0,
    })
    db.close()
  })

  it("persists WhatsApp Business App contact sync, including phone-less BSUIDs", async () => {
    const { db, env } = setup()

    await handleMetaPayload(
      env,
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "12345",
            changes: [
              {
                field: "smb_app_state_sync",
                value: {
                  state_sync: [
                    {
                      type: "contact",
                      action: "add",
                      contact: {
                        user_id: "US.123456789",
                        phone_number: "15551234567",
                        full_name: "Contato",
                      },
                    },
                    {
                      type: "contact",
                      action: "add",
                      contact: { user_id: "US.987654321", username: "cliente" },
                    },
                    {
                      type: "contact",
                      action: "remove",
                      contact: { user_id: "US.123456789" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      "app-contact-sync-hash",
    )

    expect(
      db
        .prepare(
          "SELECT user_id,phone_e164,is_removed FROM whatsapp_business_app_contacts ORDER BY user_id",
        )
        .all(),
    ).toEqual([
      {
        user_id: "US.123456789",
        phone_e164: "+15551234567",
        is_removed: 1,
      },
      { user_id: "US.987654321", phone_e164: null, is_removed: 0 },
    ])
    expect(
      db
        .prepare("SELECT event_type,status FROM webhook_events")
        .get(),
    ).toMatchObject({
      event_type: "smb_app_state_sync",
      status: "processed",
    })
    db.close()
  })

  it("remove somente o aviso de solicitação humana, preservando atribuição e pausa da IA", async () => {
    const { db, call } = setup()
    db.exec(`UPDATE conversations SET human_requested_at=CURRENT_TIMESTAMP,assigned_to='user',assignment_revision=3;
      UPDATE leads SET ai_handoff_at=CURRENT_TIMESTAMP,next_action='Cliente quer falar com o vendedor';`)
    expect((await call("/api/conversations/conv/human-request", "DELETE", "agent"))?.status).toBe(200)
    expect(db.prepare("SELECT human_requested_at,assigned_to,assignment_revision FROM conversations").get()).toMatchObject({
      human_requested_at: null, assigned_to: "user", assignment_revision: 3,
    })
    expect(db.prepare("SELECT ai_handoff_at,next_action FROM leads").get()).toMatchObject({
      ai_handoff_at: expect.any(String), next_action: "Cliente quer falar com o vendedor",
    })
    expect((await call("/api/conversations/conv/human-request", "DELETE", "agent", "other"))?.status).toBe(404)
    expect((await call("/api/conversations/conv/human-request", "DELETE", "agent"))?.status).toBe(200)
    db.close()
  })

  it("remove todos os avisos da empresa, inclusive fora da lista, sem alterar o atendimento ou outras empresas", async () => {
    const { db, call } = setup()
    db.exec(`
      INSERT INTO organizations(id,name,slug) VALUES('other','Outra','outra');
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('other-contact','other','15550000000');
      INSERT INTO integrations(id,organization_id,provider) VALUES('other-integration','other','meta_whatsapp');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,human_requested_at) VALUES('other-conv','other','other-contact','other-integration',CURRENT_TIMESTAMP);
      UPDATE conversations SET human_requested_at=CURRENT_TIMESTAMP,assigned_to='user',assignment_revision=3,ai_state='HUMANO',priority=1,unread_count=2 WHERE id='conv';
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<205)
        INSERT INTO contacts(id,organization_id,phone_e164) SELECT 'contact-'||i,'org','9'||i FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<205)
        INSERT INTO conversations(id,organization_id,contact_id,integration_id,human_requested_at)
        SELECT 'conversation-'||i,'org','contact-'||i,'integration',CURRENT_TIMESTAMP FROM n;
    `)
    const response = await call("/api/conversations/human-requests", "DELETE", "agent")
    expect(await response?.json()).toEqual({ ok: true, cleared: 206 })
    expect(db.prepare("SELECT COUNT(*) count FROM conversations WHERE organization_id='org' AND human_requested_at IS NOT NULL").get()).toMatchObject({ count: 0 })
    expect(db.prepare("SELECT human_requested_at,assigned_to,assignment_revision,ai_state,priority,unread_count FROM conversations WHERE id='conv'").get())
      .toMatchObject({ human_requested_at: null, assigned_to: "user", assignment_revision: 3, ai_state: "HUMANO", priority: 1, unread_count: 2 })
    expect(db.prepare("SELECT human_requested_at FROM conversations WHERE id='other-conv'").get()).toMatchObject({ human_requested_at: expect.any(String) })
    expect(await (await call("/api/conversations/human-requests", "DELETE", "agent"))?.json()).toEqual({ ok: true, cleared: 0 })
    db.close()
  })

  it("permite marcar como não lida para toda a equipe sem reduzir contagem existente", async () => {
    const { db, call } = setup()
    expect((await call("/api/conversations/conv/unread", "POST", "agent"))?.status).toBe(200)
    expect(db.prepare("SELECT unread_count FROM conversations").get()).toMatchObject({ unread_count: 1 })
    db.exec("UPDATE conversations SET unread_count=5")
    await call("/api/conversations/conv/unread", "POST", "agent")
    expect(db.prepare("SELECT unread_count FROM conversations").get()).toMatchObject({ unread_count: 5 })
    db.close()
  })

  it("marca uma conversa como lida sem remover aviso nem alterar outras empresas", async () => {
    const { db, call } = setup()
    db.exec(`
      INSERT INTO organizations(id,name,slug) VALUES('other','Outra','outra');
      UPDATE conversations SET unread_count=4,human_requested_at=CURRENT_TIMESTAMP,ai_state='HUMANO' WHERE id='conv';
    `)
    expect((await call("/api/conversations/conv/read", "POST", "agent", "other"))?.status).toBe(404)
    expect(db.prepare("SELECT unread_count FROM conversations WHERE id='conv'").get()).toMatchObject({ unread_count: 4 })
    expect((await call("/api/conversations/conv/read", "POST", "agent"))?.status).toBe(200)
    expect(db.prepare("SELECT unread_count,human_requested_at,ai_state FROM conversations WHERE id='conv'").get())
      .toMatchObject({ unread_count: 0, human_requested_at: expect.any(String), ai_state: "HUMANO" })
    db.close()
  })

  it("marca todas as conversas da empresa como lidas, inclusive fora do limite da lista", async () => {
    const { db, call } = setup()
    db.exec(`
      INSERT INTO organizations(id,name,slug) VALUES('other','Outra','outra');
      INSERT INTO contacts(id,organization_id,phone_e164) VALUES('other-contact','other','15550000000');
      INSERT INTO integrations(id,organization_id,provider) VALUES('other-integration','other','meta_whatsapp');
      INSERT INTO conversations(id,organization_id,contact_id,integration_id,unread_count)
        VALUES('other-conv','other','other-contact','other-integration',3);
      UPDATE conversations SET unread_count=2,human_requested_at=CURRENT_TIMESTAMP,ai_state='HUMANO' WHERE id='conv';
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
        INSERT INTO contacts(id,organization_id,phone_e164) SELECT 'bulk-'||i,'org','9'||i FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
        INSERT INTO conversations(id,organization_id,contact_id,integration_id,unread_count)
        SELECT 'bulk-conv-'||i,'org','bulk-'||i,'integration',1 FROM n;
    `)
    expect(await (await call("/api/conversations/read-all", "POST", "agent"))?.json()).toEqual({ ok: true, marked: 202 })
    expect(db.prepare("SELECT COUNT(*) count FROM conversations WHERE organization_id='org' AND unread_count>0").get()).toMatchObject({ count: 0 })
    expect(db.prepare("SELECT unread_count,human_requested_at,ai_state FROM conversations WHERE id='conv'").get())
      .toMatchObject({ unread_count: 0, human_requested_at: expect.any(String), ai_state: "HUMANO" })
    expect(db.prepare("SELECT unread_count FROM conversations WHERE id='other-conv'").get()).toMatchObject({ unread_count: 3 })
    expect(await (await call("/api/conversations/read-all", "POST", "agent"))?.json()).toEqual({ ok: true, marked: 0 })
    db.close()
  })

  it("restringe exclusões a administradores e isola organizações", async () => {
    const { db, call } = setup()
    expect((await call("/api/messages/message", "DELETE", "agent"))?.status).toBe(403)
    expect((await call("/api/conversations/conv", "DELETE", "manager"))?.status).toBe(403)
    expect((await call("/api/messages/message", "DELETE", "admin", "other"))?.status).toBe(404)
    expect(db.prepare("SELECT count(*) n FROM messages").get()).toMatchObject({ n: 1 })
    db.close()
  })

  it("remove mensagem, preserva a janela de atendimento e impede reimportação", async () => {
    const { db, env, call } = setup()
    expect((await call("/api/messages/message", "DELETE"))?.status).toBe(200)
    expect(db.prepare("SELECT count(*) n FROM messages").get()).toMatchObject({ n: 0 })
    const thread = await call("/api/conversations/conv/messages", "GET")
    expect(await thread?.json()).toMatchObject({ messages: [], windowOpen: true })
    await handleMetaPayload(env, {
      object: "whatsapp_business_account",
      entry: [{ id: "12345", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "98765" },
        messages: [{ id: "wamid", from: "15551234567", type: "text", text: { body: "Olá" }, timestamp: "1700000000" }],
      } }] }],
    }, "hash")
    expect(db.prepare("SELECT count(*) n FROM messages").get()).toMatchObject({ n: 0 })
    db.close()
  })

  it("exclui conversa e histórico sem excluir o lead", async () => {
    const { db, call } = setup()
    expect((await call("/api/conversations/conv", "DELETE"))?.status).toBe(200)
    expect(db.prepare("SELECT count(*) n FROM conversations").get()).toMatchObject({ n: 0 })
    expect(db.prepare("SELECT count(*) n FROM messages").get()).toMatchObject({ n: 0 })
    expect(db.prepare("SELECT count(*) n FROM leads").get()).toMatchObject({ n: 1 })
    expect(db.prepare("SELECT conversation_id FROM deleted_whatsapp_messages").get()).toMatchObject({ conversation_id: null })
    db.close()
  })

  it("impede exclusão durante envio", async () => {
    const { db, call } = setup()
    db.exec("UPDATE messages SET status='queued'")
    expect((await call("/api/messages/message", "DELETE"))?.status).toBe(409)
    expect((await call("/api/conversations/conv", "DELETE"))?.status).toBe(409)
    db.close()
  })
})

it("processa o atendimento por menus no job real sem chamar OpenAI e pausa para a equipe", async () => {
  const { db, env } = setup()
  env.ENCRYPTION_KEY = btoa("01234567890123456789012345678901")
  env.GRAPH_API_BASE = "https://graph.example.test"
  db.prepare("UPDATE integrations SET access_token_enc=? WHERE id='integration'").run(await encryptToken(env, "test-token"))
  const definition = JSON.stringify(createMenuTemplate(true))
  db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('menus','org','Menus','active',?,?)").run(definition, definition)
  db.prepare("INSERT INTO whatsapp_processing_jobs(id,organization_id,conversation_id,inbound_external_id) VALUES('start','org','conv','wamid')").run()
  const requests: Array<Record<string, any>> = []
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    expect(String(url)).toContain("graph.example.test")
    requests.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ messages: [{ id: "sent-" + requests.length }] }), { status: 200 })
  }))
  await processWhatsAppJob(env, "start")
  expect(requests).toHaveLength(1)
  expect(requests[0]?.interactive?.body?.text).toContain("Bem-vindo")
  expect(requests[0]?.interactive?.action?.sections?.[0]?.rows).toHaveLength(6)
  db.prepare("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json,content_available,external_created_at) VALUES('human','org','conv','human-choice','inbound','interactive','Falar com equipe','received',?,1,strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
    .run(JSON.stringify({ interactive_reply_id: "menu-equipe" }))
  db.prepare("INSERT INTO whatsapp_processing_jobs(id,organization_id,conversation_id,inbound_external_id) VALUES('human-job','org','conv','human-choice')").run()
  await processWhatsAppJob(env, "human-job")
  expect(requests).toHaveLength(2)
  expect(db.prepare("SELECT ai_state,human_requested_at FROM conversations WHERE id='conv'").get()).toMatchObject({ ai_state: "HUMANO", human_requested_at: expect.any(String) })
  expect(db.prepare("SELECT count(*) count FROM whatsapp_processing_jobs WHERE status='completed'").get()).toMatchObject({ count: 2 })
  db.close()
})
