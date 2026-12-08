import { createMenuTemplate } from "../worker/menu-template"
import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env, Session } from "../worker/index"
import {
  executeInboundWorkflows,
  hasActiveMenuWorkflow,
  workflowRoutes,
} from "../worker/workflows"
import {
  DEFAULT_WORKFLOW,
  GOO_THEO_WORKFLOW,
  validateWorkflowDefinition,
} from "../worker/workflow-model"
import { whatsappRoutes } from "../worker/whatsapp"

afterEach(() => vi.unstubAllGlobals())

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES
      ('org','GoO','goo'),('other','Outra','outra');
    INSERT INTO users(id,email,name,password_hash,password_salt) VALUES
      ('admin','admin@example.com','Admin','hash','salt');
    INSERT INTO organization_members(organization_id,user_id,role)
      VALUES('org','admin','admin');
    INSERT INTO contacts(id,organization_id,phone_e164,name)
      VALUES('contact','org','15551234567','Cliente');
    INSERT INTO integrations(id,organization_id,provider)
      VALUES('integration','org','meta_whatsapp');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id)
      VALUES('conversation','org','contact','integration');
    INSERT INTO leads(id,organization_id,contact_id,status)
      VALUES('lead','org','contact','new');
    INSERT INTO messages(
      id,organization_id,conversation_id,external_id,direction,type,body,status
    ) VALUES('message','org','conversation','inbound-1','inbound','text',
      'Quero saber sobre financiamento','received');
  `)
  const env = {
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          bind(...values: unknown[]) {
            args = values
            return this
          },
          async first() {
            return db.prepare(sql).get(...(args as never[])) ?? null
          },
          async all() {
            return { results: db.prepare(sql).all(...(args as never[])) }
          },
          async run() {
            const result = db.prepare(sql).run(...(args as never[]))
            return { meta: { changes: Number(result.changes) } }
          },
        }
      },
    },
  } as unknown as Env
  const auth: Session = { userId: "admin", organizationId: "org", role: "admin" }
  const call = (path: string, method: string, body?: unknown, session = auth) => {
    const url = new URL(`https://example.com/api/workflows${path}`)
    const request = new Request(url, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    })
    return workflowRoutes(request, env, url, session)
  }
  return { db, env, auth, call }
}

describe("validação de fluxos", () => {
  it("simula o formulário prioritário sem gravar evento nem avisar equipe", async () => {
    const { db, call } = setup()
    db.exec("INSERT INTO priority_form_settings(organization_id,enabled) VALUES('org',1)")
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('goo','org','Theo','draft',?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW))
    const message = "Nome: Cliente\nTelefone: 31999999999\nModelo de interesse: TERA\nForma de pagamento: Financiamento\nNome limpo (autodeclarado): Sim\nBom score (autodeclarado): Sim\nPrazo de compra: O quanto antes."
    const response = await call("/goo/test", "POST", { message, firstMessage: true })
    expect(await response?.json()).toMatchObject({ priorityFormMatched: true, sideEffects: false })
    expect(db.prepare("SELECT COUNT(*) count FROM priority_form_events").get()).toMatchObject({ count: 0 })
    expect(db.prepare("SELECT human_requested_at AS requested FROM conversations").get()).toMatchObject({ requested: null })
    db.close()
  })

  it("valida os limites e a unicidade das opções do menu", () => {
    const definition = structuredClone(GOO_THEO_WORKFLOW)
    const menu = definition.nodes.find((node) => node.kind === "send_list")!
    menu.config.rows = [{ id: "duplicado", title: "Um" }, { id: "duplicado", title: "Dois" }]
    expect(validateWorkflowDefinition(definition).error).toContain("únicos")
    menu.config.rows = Array.from({ length: 11 }, (_, i) => ({ id: `id-${i}`, title: "Opção" }))
    expect(validateWorkflowDefinition(definition).error).toContain("10 opções")
    menu.config.rows = [{ id: "id", title: "x".repeat(25) }]
    expect(validateWorkflowDefinition(definition).error).toContain("24 caracteres")
  })
  it("aceita o gatilho inicial e rejeita ciclos, nós desconectados e condições incompletas", () => {
    expect(validateWorkflowDefinition(DEFAULT_WORKFLOW).definition).toBeTruthy()
    expect(
      validateWorkflowDefinition({
        nodes: [
          { id: "trigger", type: "trigger", kind: "message_received", config: {} },
          { id: "action", type: "action", kind: "stop", config: {} },
        ],
        edges: [{ id: "a", source: "trigger", target: "action" }, { id: "b", source: "action", target: "trigger" }],
      }).error,
    ).toContain("ciclos")
    expect(
      validateWorkflowDefinition({
        nodes: [
          { id: "trigger", type: "trigger", kind: "message_received", config: {} },
          { id: "action", type: "action", kind: "stop", config: {} },
        ],
        edges: [],
      }).error,
    ).toContain("conectados")
    expect(
      validateWorkflowDefinition({
        nodes: [
          { id: "trigger", type: "trigger", kind: "message_received", config: {} },
          { id: "condition", type: "condition", kind: "is_priority", config: {} },
          { id: "yes", type: "action", kind: "stop", config: {} },
          { id: "no", type: "action", kind: "stop", config: {} },
        ],
        edges: [
          { id: "a", source: "trigger", target: "condition" },
          { id: "b", source: "condition", target: "yes", sourceHandle: "true" },
          { id: "c", source: "condition", target: "no", sourceHandle: "true" },
        ],
      }).error,
    ).toContain("verdadeiro e falso")
  })
})

describe("API de fluxos", () => {
  it("testa alterações ainda não salvas e percorre respostas interativas sem modificar o rascunho", async () => {
    const { db, call } = setup()
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('goo','org','Theo','draft',?)")
      .run(JSON.stringify(DEFAULT_WORKFLOW))
    const first = await call("/goo/test", "POST", { message: "Olá", firstMessage: true, definition: GOO_THEO_WORKFLOW })
    const greeting = await first!.json()
    expect(greeting.steps.map((step: { kind: string }) => step.kind)).toContain("send_list")
    const choice = await call("/goo/test", "POST", { message: "Conhecer modelos", menuChoice: "goo-modelos", definition: GOO_THEO_WORKFLOW })
    const selected = await choice!.json()
    expect(selected.steps.map((step: { kind: string }) => step.kind)).toContain("send_catalog")
    expect(JSON.parse((db.prepare("SELECT draft_json FROM workflows WHERE id='goo'").get() as { draft_json: string }).draft_json))
      .toEqual(DEFAULT_WORKFLOW)
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_runs").get()).toMatchObject({ count: 0 })
    db.close()
  })

  it("mostra falha da IA na simulação sem registrar mensagens ou ocultar o caminho", async () => {
    const { db, call } = setup()
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('goo','org','Theo','draft',?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW))
    const response = await call("/goo/test", "POST", { message: "Como funciona o financiamento?", firstMessage: true, aiPreview: true, history: [] })
    expect(response?.status).toBe(200)
    expect(await response?.json()).toMatchObject({ matched: true, aiError: expect.stringContaining("chave da OpenAI") })
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages").get()).toMatchObject({ count: 1 })
    db.close()
  })

  it.each(["oi", "Olá, tudo bem? 😊", "Bom dia!", "Oi, boa tarde", "Opa"])(
    "envia só o menu para a saudação inicial %s, no teste e na execução",
    async (message) => {
      const { db, env, call } = setup()
      env.OPENAI_API_KEY = "test-key"
      db.exec("INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1)")
      db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('goo','org','Theo','active',?,?)")
        .run(JSON.stringify(GOO_THEO_WORKFLOW), JSON.stringify(GOO_THEO_WORKFLOW))
      db.prepare("UPDATE messages SET body=? WHERE id='message'").run(message)
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      const response = await call("/goo/test", "POST", { message, firstMessage: true, aiPreview: true, history: [] })
      const simulation = await response!.json()
      expect(simulation.aiReply).toBeUndefined()
      expect(simulation.aiError).toBeUndefined()
      expect(simulation.steps).toContainEqual(expect.objectContaining({ kind: "reply_with_ai", result: "IA não acionada: saudação simples" }))
      const sendList = vi.fn(async () => {})
      const actual = await executeInboundWorkflows(env, "org", "conversation", "inbound-1", {
        async sendMessage() {}, sendList, async sendCatalog() {},
      })
      expect(actual).toMatchObject({ sentMessage: true, continueAfterSend: false })
      expect(sendList).toHaveBeenCalledOnce()
      expect(fetchMock).not.toHaveBeenCalled()
      db.close()
    },
  )

  it("não ignora perguntas que acompanham a saudação ou mensagens posteriores", async () => {
    const { db, call } = setup()
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('goo','org','Theo','draft',?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW))
    for (const [message, firstMessage] of [["Oi, quanto custa?", true], ["Bom dia, quero o catálogo", true], ["Oi", false]] as const) {
      const response = await call("/goo/test", "POST", { message, firstMessage, aiPreview: true, history: [] })
      expect(await response?.json()).toMatchObject({ aiError: expect.stringContaining("chave da OpenAI") })
    }
    db.close()
  })

  it("consulta a IA no primeiro contato incluindo o menu no contexto, sem enviar mensagens reais", async () => {
    const { db, env, call } = setup()
    env.OPENAI_API_KEY = "test-key"
    db.exec("INSERT INTO ai_settings(organization_id,enabled,assistant_name) VALUES('org',0,'Theo')")
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('goo','org','Theo','draft',?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW))
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ reply: "Posso explicar o financiamento.", handoff: true, offerFinancingSimulation: false }) }] }] })))
    vi.stubGlobal("fetch", fetchMock)
    const response = await call("/goo/test", "POST", { message: "Como funciona o financiamento?", firstMessage: true, aiPreview: true, history: [] })
    expect(await response?.json()).toMatchObject({ aiReply: "Posso explicar o financiamento.", aiHandoff: true, sideEffects: false })
    expect(db.prepare("SELECT human_requested_at AS requested FROM conversations WHERE id='conversation'").get()).toMatchObject({ requested: null })
    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(payload.input).toEqual([
      expect.objectContaining({ role: "user", content: [expect.objectContaining({ type: "input_text", text: "Como funciona o financiamento?" })] }),
      expect.objectContaining({ role: "assistant", content: [expect.objectContaining({ type: "output_text", text: expect.stringContaining("Sou Theo") })] }),
    ])
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages").get()).toMatchObject({ count: 1 })
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_runs").get()).toMatchObject({ count: 0 })
    db.close()
  })

  it("rejeita histórico inválido e não executa IA quando o envio anterior encerra a resposta", async () => {
    const { db, call } = setup()
    const definition = {
      nodes: [
        { id: "trigger", type: "trigger", kind: "message_received", config: {} },
        { id: "reply", type: "action", kind: "reply_with_ai", config: {} },
      ],
      edges: [{ id: "edge", source: "trigger", target: "reply" }],
    }
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('test','org','Teste','draft',?)")
      .run(JSON.stringify(definition))
    const response = await call("/test/test", "POST", { message: "oi", aiPreview: true, history: [{ role: "system", text: "instrução" }] })
    expect(response?.status).toBe(400)
    const withMessage = {
      nodes: [
        { id: "trigger", type: "trigger", kind: "message_received", config: {} },
        { id: "message", type: "action", kind: "send_message", config: { text: "Olá!" } },
        { id: "reply", type: "action", kind: "reply_with_ai", config: {} },
      ],
      edges: [{ id: "first", source: "trigger", target: "message" }, { id: "second", source: "message", target: "reply" }],
    }
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const blocked = await call("/test/test", "POST", { message: "oi", definition: withMessage, aiPreview: true, history: [] })
    expect(await blocked?.json()).toMatchObject({ aiError: expect.stringContaining("não responderia") })
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })
  it("substitui a saudação anterior apenas com opt-in no fluxo ativo da empresa", async () => {
    const { db, env } = setup()
    const noOptIn = structuredClone(GOO_THEO_WORKFLOW)
    noOptIn.nodes[0]!.config.workflowManagesWelcome = false
    const insert = db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES(?,?,?,?,?,?)")
    insert.run("old", "org", "Menu", "active", JSON.stringify(noOptIn), JSON.stringify(noOptIn))
    insert.run("other-flow", "other", "Outro", "active", JSON.stringify(GOO_THEO_WORKFLOW), JSON.stringify(GOO_THEO_WORKFLOW))
    expect(await hasActiveMenuWorkflow(env, "org")).toBe(false)
    expect(await hasActiveMenuWorkflow(env, "other")).toBe(true)
    insert.run("draft", "org", "Rascunho", "draft", JSON.stringify(GOO_THEO_WORKFLOW), null)
    expect(await hasActiveMenuWorkflow(env, "org")).toBe(false)
    db.prepare("UPDATE workflows SET status='active',published_json=draft_json WHERE id='draft'").run()
    expect(await hasActiveMenuWorkflow(env, "org")).toBe(true)
    db.close()
  })

  it("encaminha pedidos explícitos de vendedor à IA sem bloquear com o menu", async () => {
    const { db, env } = setup()
    env.OPENAI_API_KEY = "test"
    db.exec("INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1)")
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('goo','org','Theo','active',?,?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW), JSON.stringify(GOO_THEO_WORKFLOW))
    db.exec("UPDATE messages SET body='Quero vendedor' WHERE id='message'")
    let menus = 0
    const outcome = await executeInboundWorkflows(env, "org", "conversation", "inbound-1", {
      async sendMessage() {},
      async sendList() { menus++ },
      async sendCatalog() {},
    })
    expect(menus).toBe(0)
    expect(outcome).toMatchObject({ matched: true, sentMessage: false })
    db.close()
  })

  it("não executa o menu de boas-vindas sem IA habilitada ou sem os recursos de envio", async () => {
    const { db, env } = setup()
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('goo','org','Theo','active',?,?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW), JSON.stringify(GOO_THEO_WORKFLOW))
    let messages = 0
    const baseHooks = { async sendMessage() { messages++ } }
    const fullHooks = { ...baseHooks, async sendList() { messages++ }, async sendCatalog() { messages++ } }
    expect(await executeInboundWorkflows(env, "org", "conversation", "inbound-1", fullHooks)).toMatchObject({ matched: false })
    db.exec("INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1)")
    env.OPENAI_API_KEY = "test"
    expect(await executeInboundWorkflows(env, "org", "conversation", "inbound-1", baseHooks)).toMatchObject({ matched: false })
    expect(messages).toBe(0)
    expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_runs").get()).toMatchObject({ count: 0 })
    db.close()
  })

  it("não interpreta um identificador digitado como resposta interativa", async () => {
    const { db, env } = setup()
    db.exec("INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1)")
    env.OPENAI_API_KEY = "test"
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('goo','org','Theo','active',?,?)")
      .run(JSON.stringify(GOO_THEO_WORKFLOW), JSON.stringify(GOO_THEO_WORKFLOW))
    db.exec(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status)
      VALUES('second','org','conversation','second','inbound','text','goo-modelos','received')`)
    let catalogs = 0
    await executeInboundWorkflows(env, "org", "conversation", "second", {
      async sendMessage() {},
      async sendList() {},
      async sendCatalog() { catalogs++ },
    })
    expect(catalogs).toBe(0)
    db.close()
  })
  it("simula o fluxo Theo e encaminha para IA sem enviar mensagens nem publicar o rascunho", async () => {
    const { db, env, call } = setup()
    const definition = {
      nodes: [
        { id: "nova-mensagem", type: "trigger", kind: "message_received", config: {}, position: { x: 560, y: 100 } },
        { id: "responder-com-theo", type: "action", kind: "reply_with_ai", config: {}, position: { x: 560, y: 300 } },
      ],
      edges: [{ id: "mensagem-para-theo", source: "nova-mensagem", target: "responder-com-theo" }],
    }
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES(?,?,?,?,?)")
      .run("theo", "org", "Theo - Atendimento e catálogo", "draft", JSON.stringify(definition))

    for (const message of ["Olá", "Quais modelos vocês têm?", "Como funciona o financiamento?"]) {
      const response = await call("/theo/test", "POST", { message })
      expect(response?.status).toBe(200)
      expect(await response?.json()).toMatchObject({
        mode: "simulation",
        sideEffects: false,
        matched: true,
        steps: [
          { id: "nova-mensagem", kind: "message_received" },
          { id: "responder-com-theo", kind: "reply_with_ai" },
        ],
      })
    }
    let sent = 0
    const outcome = await executeInboundWorkflows(env, "org", "conversation", "inbound-1", {
      async sendMessage() { sent++ },
    })
    expect(outcome).toMatchObject({ matched: false, sentMessage: false })
    expect(sent).toBe(0)
    expect(db.prepare("SELECT status,version FROM workflows WHERE id='theo'").get())
      .toMatchObject({ status: "draft", version: 0 })
    expect(db.prepare("SELECT COUNT(*) count FROM workflow_runs").get()).toMatchObject({ count: 0 })
    db.close()
  })

  it("cria o modelo VIP inicial apenas quando a organização ainda não tem fluxos", async () => {
    const { db, call } = setup()

    expect((await call("/starter", "POST"))?.status).toBe(201)
    expect((await call("/starter", "POST"))?.status).toBe(200)
    expect(
      db.prepare("SELECT COUNT(*) count FROM workflows WHERE organization_id='org'").get(),
    ).toMatchObject({ count: 1 })

    const row = db
      .prepare("SELECT name,draft_json FROM workflows WHERE organization_id='org'")
      .get() as { name: string; draft_json: string }
    expect(row.name).toBe("VIP Routing")
    expect(JSON.parse(row.draft_json)).toMatchObject({
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: "vip-condition", kind: "is_priority" }),
        expect.objectContaining({ id: "vip-note", kind: "private_note" }),
        expect.objectContaining({ id: "standard-ai", kind: "reply_with_ai" }),
      ]),
    })
    db.close()
  })

  it("cria, publica, simula sem efeitos e mantém isolamento por organização", async () => {
    const { db, call } = setup()
    const created = await call("", "POST", {
      name: "Primeiro atendimento",
      definition: DEFAULT_WORKFLOW,
    })
    expect(created?.status).toBe(201)
    const { id } = (await created!.json()) as { id: string }

    const published = await call(`/${id}/publish`, "POST")
    expect(published?.status).toBe(200)
    expect(
      db.prepare("SELECT status,version FROM workflows WHERE id=?").get(id),
    ).toMatchObject({ status: "active", version: 1 })

    const simulated = await call(`/${id}/test`, "POST", { message: "oi" })
    expect(await simulated?.json()).toMatchObject({
      mode: "simulation",
      sideEffects: false,
      matched: true,
    })
    const vipPreview = await call(`/${id}/test`, "POST", {
      message: "oi",
      priority: true,
    })
    expect((await vipPreview?.json()).steps.map((step: { id: string }) => step.id)).toEqual([
      "trigger-message",
      "vip-condition",
      "vip-note",
    ])
    const standardPreview = await call(`/${id}/test`, "POST", {
      message: "oi",
      priority: false,
    })
    expect((await standardPreview?.json()).steps.map((step: { id: string }) => step.id)).toEqual([
      "trigger-message",
      "vip-condition",
      "standard-ai",
    ])
    expect(db.prepare("SELECT COUNT(*) count FROM workflow_runs").get()).toMatchObject({ count: 0 })

    const other: Session = { userId: "admin", organizationId: "other", role: "admin" }
    expect((await call(`/${id}`, "GET", undefined, other))?.status).toBe(404)
    db.close()
  })
})

describe("execução de fluxos", () => {
  it("sinaliza uma atribuição à equipe e restringe os avisos à empresa", async () => {
    const { db, env, auth } = setup()
    const definition = {
      nodes: [
        { id: "trigger", type: "trigger", kind: "message_received", config: {} },
        { id: "handoff", type: "action", kind: "assign_to_human", config: { assigneeId: "admin" } },
      ],
      edges: [{ id: "edge", source: "trigger", target: "handoff" }],
    }
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json,version) VALUES('assigned','org','Equipe','active',?,?,1)")
      .run(JSON.stringify(definition), JSON.stringify(definition))
    await executeInboundWorkflows(env, "org", "conversation", "inbound-1", {
      async sendMessage() {},
    })
    expect(db.prepare("SELECT ai_state,assigned_to,human_requested_at FROM conversations WHERE id='conversation'").get())
      .toMatchObject({ ai_state: "HUMANO", assigned_to: "admin", human_requested_at: expect.any(String) })
    const url = new URL("https://example.com/api/conversations/human-requests")
    const response = await whatsappRoutes(new Request(url), env, url, auth)
    expect(await response?.json()).toMatchObject({ results: [{ id: "conversation", name: "Cliente" }] })
    const other = await whatsappRoutes(new Request(url), env, url, { ...auth, organizationId: "other" })
    expect(await other?.json()).toMatchObject({ results: [] })
    db.close()
  })

  it("encaminha cada opção do menu GoO e não reenvia o menu após o primeiro contato", async () => {
    const { db, env, call } = setup()
    expect(validateWorkflowDefinition(GOO_THEO_WORKFLOW).error).toBeUndefined()
    db.prepare("INSERT INTO ai_settings(organization_id,enabled,assistant_name) VALUES('org',1,'Theo')").run()
    env.OPENAI_API_KEY = "test"
    const definition = JSON.stringify(GOO_THEO_WORKFLOW)
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json,version) VALUES('goo','org','GoO','active',?,?,1)")
      .run(definition, definition)
    const messages: string[] = []
    let menus = 0
    let catalogs = 0
    const hooks = {
      async sendMessage(text: string) { messages.push(text) },
      async sendList(text: string, list: { button: string; rows: Array<{ id: string; title: string }> }) {
        expect(text).toContain("Theo")
        expect(list.rows.map((row) => row.id)).toEqual([
          "goo-modelos", "goo-precos", "goo-financiamento",
          "goo-assistencia", "goo-pecas", "goo-duvidas",
        ])
        menus++
      },
      async sendCatalog() { catalogs++ },
    }
    const initial = await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks)
    expect(initial).toMatchObject({ sentMessage: true, continueAfterSend: true })
    expect(menus).toBe(1)
    expect(catalogs).toBe(0)
    await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks)
    expect(menus).toBe(1)

    for (const [index, choice] of ["goo-modelos", "goo-precos", "goo-financiamento", "goo-assistencia", "goo-pecas", "goo-duvidas", "goo-equipe"].entries()) {
      const externalId = `choice-${index}`
      db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json)
        VALUES(?, 'org','conversation',?,'inbound','interactive',?,'received',?)`)
        .run(externalId, externalId, choice, JSON.stringify({ interactive_reply_id: choice }))
      const simulation = await call("/goo/test", "POST", { message: choice, menuChoice: choice })
      const preview = await simulation?.json()
      expect(preview.steps.some((step: { id: string }) =>
        step.id === (index === 0 ? "resposta-0" : index === 6 ? "atendimento-humano" : `resposta-${index}`))).toBe(true)
      const outcome = await executeInboundWorkflows(env, "org", "conversation", externalId, hooks)
      expect(outcome.matched).toBe(true)
      expect(menus).toBe(1)
      expect(catalogs).toBe(index === 0 ? 1 : 2)
    }
    expect(messages.some((text) => text.includes("catálogo completo"))).toBe(true)
    expect(db.prepare("SELECT ai_state, human_requested_at FROM conversations WHERE id='conversation'").get())
      .toMatchObject({ ai_state: "HUMANO", human_requested_at: expect.any(String) })
    db.close()
  })

  it("informa pagamentos antes de enfileirar o catálogo ao escolher preços, sem repetir em retentativa", async () => {
    const { db, env, call } = setup()
    db.exec("INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1)")
    env.OPENAI_API_KEY = "test"
    const definition = JSON.stringify(GOO_THEO_WORKFLOW)
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json,version) VALUES('goo','org','GoO','active',?,?,1)")
      .run(definition, definition)
    db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json)
      VALUES('price','org','conversation','price','inbound','interactive','Preços e pagamento','received',?)`)
      .run(JSON.stringify({ interactive_reply_id: "goo-precos" }))
    const events: string[] = []
    const hooks = {
      async sendMessage(text: string) { events.push(text) },
      async sendList() {},
      async sendCatalog() { events.push("catalog-queued") },
    }
    const preview = await call("/goo/test", "POST", { message: "Preços e pagamento", menuChoice: "goo-precos" })
    const simulation = await preview!.json()
    expect(simulation.steps.map((step: { kind: string }) => step.kind)).toEqual(
      expect.arrayContaining(["send_message", "send_catalog"]),
    )
    expect(await executeInboundWorkflows(env, "org", "conversation", "price", hooks))
      .toMatchObject({ sentMessage: true, continueAfterSend: false })
    await executeInboundWorkflows(env, "org", "conversation", "price", hooks)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatch(/Pix.*dinheiro.*21 vezes.*Sicredi.*36 parcelas.*disposição/i)
    expect(events[1]).toBe("catalog-queued")
    db.close()
  })

  it("retoma o enfileiramento de preços sem repetir a mensagem após uma falha", async () => {
    const { db, env } = setup()
    db.exec("INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1)")
    env.OPENAI_API_KEY = "test"
    const definition = JSON.stringify(GOO_THEO_WORKFLOW)
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json,version) VALUES('goo','org','GoO','active',?,?,1)")
      .run(definition, definition)
    db.prepare(`INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json)
      VALUES('price','org','conversation','price','inbound','interactive','Preços e pagamento','received',?)`)
      .run(JSON.stringify({ interactive_reply_id: "goo-precos" }))
    const sendMessage = vi.fn(async () => {})
    const sendCatalog = vi.fn().mockRejectedValueOnce(new Error("fila indisponível")).mockResolvedValueOnce(undefined)
    const hooks = { sendMessage, sendCatalog, async sendList() {} }
    await expect(executeInboundWorkflows(env, "org", "conversation", "price", hooks)).rejects.toThrow("fila indisponível")
    await executeInboundWorkflows(env, "org", "conversation", "price", hooks)
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(sendCatalog).toHaveBeenCalledTimes(2)
    db.close()
  })

  it("envia uma mensagem aceita uma única vez para a mesma mensagem de entrada", async () => {
    const { db, env } = setup()
    const definition = {
      nodes: [
        { id: "trigger", type: "trigger", kind: "message_received", config: {} },
        { id: "reply", type: "action", kind: "send_message", config: { text: "Olá {{contact.name}}" } },
      ],
      edges: [{ id: "edge", source: "trigger", target: "reply" }],
    }
    db.prepare(
      `INSERT INTO workflows(
        id,organization_id,name,status,draft_json,published_json,version
      ) VALUES('workflow','org','Teste','active',?,?,1)`,
    ).run(JSON.stringify(definition), JSON.stringify(definition))
    let sendCount = 0
    const hooks = {
      async sendMessage(text: string, key: string) {
        expect(text).toBe("Olá Cliente")
        expect(key).toContain("workflow:")
        sendCount += 1
      },
    }

    expect(
      await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks),
    ).toMatchObject({ matched: true, sentMessage: true })
    await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks)
    expect(sendCount).toBe(1)
    expect(db.prepare("SELECT status FROM workflow_runs").get()).toMatchObject({ status: "completed" })
    expect(db.prepare("SELECT status FROM workflow_run_steps WHERE node_id='reply'").get()).toMatchObject({ status: "completed" })
    db.close()
  })
})

describe("atendimento por menus sem IA", () => {
  it.each([false, true])("oferece uma cópia independente, válida e sem IA (Goo: %s)", goo => {
    const definition = createMenuTemplate(goo)
    expect(validateWorkflowDefinition(definition).error).toBeUndefined()
    expect(definition.nodes.some(node => node.kind === "reply_with_ai")).toBe(false)
    const choices = definition.nodes.filter(node => node.kind === "menu_choice").map(node => node.config.choice)
    for (const node of definition.nodes.filter(node => node.kind === "send_list")) {
      for (const row of node.config.rows as Array<{ id: string }>)
        expect(row.id === "menu-inicio" || choices.includes(row.id)).toBe(true)
    }
    definition.nodes[0]!.config.changed = true
    expect(createMenuTemplate(goo).nodes[0]!.config.changed).toBeUndefined()
    if (!goo) expect(JSON.stringify(definition)).not.toMatch(/Sicredi|Itajubá|Goo|21x|36x/)
  })

  it("executa sem chave ou configuração de IA, e não repete um evento", async () => {
    const { db, env } = setup()
    const definition = JSON.stringify(createMenuTemplate(true))
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('menu','org','Menu','active',?,?)").run(definition, definition)
    const sendList = vi.fn(async () => {})
    const hooks = { sendMessage: vi.fn(async () => {}), sendList, sendCatalog: vi.fn(async () => {}) }
    const result = await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks, true)
    expect(result.sentMessage).toBe(true)
    expect(sendList).toHaveBeenCalledTimes(1)
    expect(sendList.mock.calls[0]?.[0]).toContain("Bem-vindo")
    expect(hooks.sendCatalog).not.toHaveBeenCalled()
    await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks, true)
    expect(sendList).toHaveBeenCalledTimes(1)
    db.close()
  })

  it("aguarda o catálogo e guarda o próximo menu, sem enviá-lo antecipadamente", async () => {
    const { db, env } = setup()
    const definition = JSON.stringify(createMenuTemplate(true))
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('menu','org','Menu','active',?,?)").run(definition, definition)
    db.prepare("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,context_json) VALUES('choice','org','conversation','inbound-2','inbound','interactive','Conhecer modelos','received',?)")
      .run(JSON.stringify({ interactive_reply_id: "menu-modelos" }))
    const hooks = { sendMessage: vi.fn(async () => {}), sendList: vi.fn(async () => {}), sendCatalog: vi.fn(async () => {}) }
    await executeInboundWorkflows(env, "org", "conversation", "inbound-2", hooks, true)
    expect(hooks.sendMessage).toHaveBeenCalledOnce()
    expect(hooks.sendList).not.toHaveBeenCalled()
    expect(hooks.sendCatalog).toHaveBeenCalledWith(expect.objectContaining({ workflowId: "menu", button: "Ver opções", rows: expect.arrayContaining([{ id: "menu-financiamento", title: "Financiamento" }]) }))
    db.close()
  })

  it("simula todas as opções, inclusive retorno e entrada inválida, sem chamar IA", async () => {
    const { db, call } = setup()
    const definition = createMenuTemplate(true)
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('menu','org','Menu','draft',?)").run(JSON.stringify(definition))
    for (const choice of [...definition.nodes.filter(node => node.kind === "menu_choice").map(node => node.config.choice), "menu-inicio", "inexistente"]) {
      const response = await call("/menu/test", "POST", { message: "Escolha", menuChoice: choice, aiPreview: true, history: [] })
      const result = await response!.json()
      expect(result.aiError).toBeUndefined()
      expect(result.steps.some((step: { kind: string }) => step.kind === "reply_with_ai")).toBe(false)
      expect(result.steps.some((step: { kind: string }) => ["send_message", "send_list"].includes(step.kind))).toBe(true)
    }
    db.close()
  })

  it("protege atendimento humano e separa empresas na publicação", async () => {
    const { db, env, call } = setup()
    const definition = JSON.stringify(createMenuTemplate(true))
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('menu','org','Menu','active',?,?)").run(definition, definition)
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json) VALUES('copy','org','Cópia','draft',?)").run(definition)
    expect((await call("/copy/publish", "POST"))!.status).toBe(409)
    db.exec("UPDATE workflows SET organization_id='other' WHERE id='menu'")
    expect((await call("/copy/publish", "POST"))!.status).toBe(200)
    db.exec("UPDATE conversations SET ai_state='HUMANO'")
    const hooks = { sendMessage: vi.fn(async () => {}), sendList: vi.fn(async () => {}), sendCatalog: vi.fn(async () => {}) }
    await executeInboundWorkflows(env, "org", "conversation", "inbound-1", hooks, true)
    expect(hooks.sendList).not.toHaveBeenCalled()
    db.close()
  })
})
