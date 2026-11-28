import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../worker/index"
import { autoReply, classifyLead } from "../worker/ai"
import { sendText } from "../worker/whatsapp"

vi.mock("../worker/whatsapp", () => ({
  sendText: vi.fn(async () => new Response(null, { status: 200 })),
}))
vi.mock("../worker/catalog", () => ({
  catalogEnabled: vi.fn(async () => false),
  catalogTools: [],
  processPendingCatalogDeliveries: vi.fn(async () => {}),
  runCatalogTool: vi.fn(),
}))
vi.mock("../worker/verification", () => ({
  escapeHtml: (text: string) => text, sendNotificationEmail: vi.fn(),
}))

function setup(
  paymentViability: "blocked" | "viable" | "unknown" = "unknown",
  leadStatus = "in_service",
  score = 35,
  purchaseReadiness: "ready_now" | "considering" | "future" | "unknown" = "ready_now",
  financing?: { offerFinancingSimulation: boolean; financingNameClean: boolean; financingGoodScore: boolean },
) {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','Loja','loja');
    INSERT INTO users(id,email,name,password_hash,password_salt) VALUES('agent','agent@example.test','Agente','hash','salt');
    INSERT INTO contacts(id,organization_id,phone_e164) VALUES('contact','org','15551234567');
    INSERT INTO integrations(id,organization_id,provider) VALUES('integration','org','meta_whatsapp');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id) VALUES('conv','org','contact','integration');
    INSERT INTO leads(id,organization_id,contact_id) VALUES('lead','org','contact');
    INSERT INTO ai_settings(organization_id,enabled) VALUES('org',1);
    INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status,external_created_at,content_available)
      VALUES('in','org','conv','wamid','inbound','text','Olá','received',strftime('%Y-%m-%dT%H:%M:%fZ','now'),1);
    UPDATE conversations SET ai_catalog_status='ENVIADO' WHERE id='conv';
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
  }
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({
      reply: "Olá!", handoff: false, offerSalesperson: false, ...financing,
      lead: { status: leadStatus, score, summary: null, productInterest: null,
        mainInterest: null, budgetRange: null, paymentMethod: null, purchaseTimeline: null,
        purchaseReadiness, paymentViability },
    }) }] }],
  }))))
  return { db, env: { DB: adapter, OPENAI_API_KEY: "test" } as unknown as Env }
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("atribuição com SQL real", () => {
  it("oferece o botão em pedido de financiamento e guarda critérios autodeclarados", async () => {
    const { db, env } = setup("viable", "hot", 80, "ready_now", {
      offerFinancingSimulation: true, financingNameClean: true, financingGoodScore: true,
    })
    db.exec("INSERT INTO priority_form_settings(organization_id,enabled) VALUES('org',1)")
    await autoReply(env, "org", "conv", "wamid")
    const offer = db.prepare("SELECT id,priority_eligible FROM financing_offers").get() as { id: string; priority_eligible: number }
    expect(offer.priority_eligible).toBe(1)
    expect(offer.id).toMatch(/^finance_/)
    expect(vi.mocked(sendText).mock.calls[0][4]).toMatchObject({ financingButtonId: offer.id })
    db.close()
  })

  it("não rebaixa o formulário prioritário ao responder ou classificar a mesma mensagem", async () => {
    const { db, env } = setup("unknown", "qualified", 55, "considering")
    db.exec("UPDATE leads SET status='hot',ai_score=70; INSERT INTO priority_form_events(organization_id,conversation_id,inbound_external_id) VALUES('org','conv','wamid')")
    await autoReply(env, "org", "conv", "wamid")
    await classifyLead(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,ai_score FROM leads").get()).toMatchObject({ status: "hot", ai_score: 70 })
    expect(sendText).toHaveBeenCalledOnce()
    db.close()
  })

  it("não pausa a IA apenas porque a conversa foi atribuída a uma pessoa", async () => {
    const { db, env } = setup()
    db.exec("UPDATE conversations SET assigned_to='agent' WHERE id='conv'")
    expect(await autoReply(env, "org", "conv", "wamid")).toBe(true)
    expect(sendText).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT ai_reply_lock FROM conversations WHERE id='conv'").get()).toMatchObject({ ai_reply_lock: null })
    expect(db.prepare("SELECT ai_state FROM conversations WHERE id='conv'").get()).toMatchObject({ ai_state: "IA_ATIVA" })
    db.close()
  })

  it("retoma após mensagem humana anterior quando o atendimento volta para a IA", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,created_at)
        VALUES('human','org','conv','outbound','text','Resposta','sent',0,datetime('now','-1 minute'));
      UPDATE conversations SET ai_state='IA_ATIVA',ai_resumed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),assignment_revision=1 WHERE id='conv';
    `)
    expect(await autoReply(env, "org", "conv", "wamid")).toBe(true)
    expect(sendText).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT ai_reply_lock FROM conversations WHERE id='conv'").get()).toMatchObject({ ai_reply_lock: null })
    db.close()
  })

  it("mantém a IA pausada após mensagem humana até a retomada explícita, mesmo após 30 minutos", async () => {
    const { db, env } = setup()
    db.exec(`
      INSERT INTO messages(id,organization_id,conversation_id,direction,type,body,status,is_ai,created_at)
        VALUES('human','org','conv','outbound','text','Resposta','sent',0,datetime('now','-1 hour'));
      UPDATE conversations SET ai_state='HUMANO',ai_resumed_at=datetime('now','-2 hours') WHERE id='conv';
    `)
    await autoReply(env, "org", "conv", "wamid")
    expect(sendText).not.toHaveBeenCalled()
    db.close()
  })

  it("não pausa a IA apenas por existir uma solicitação de atendimento humano", async () => {
    const { db, env } = setup()
    db.exec("UPDATE leads SET ai_handoff_at=CURRENT_TIMESTAMP WHERE id='lead'")
    expect(await autoReply(env, "org", "conv", "wamid")).toBe(true)
    expect(sendText).toHaveBeenCalledOnce()
    db.close()
  })

  it("não classifica como quente nem oferece vendedor quando o pagamento está impedido", async () => {
    const { db, env } = setup("blocked", "hot", 90)
    await autoReply(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,financial_pending,ai_score FROM leads").get()).toMatchObject({
      status: "follow_up", financial_pending: 1, ai_score: 69,
    })
    expect(vi.mocked(sendText).mock.calls[0][4]).toMatchObject({ talkButton: false })
    db.close()
  })

  it("permite reclassificar como quente quando há pagamento viável", async () => {
    const { db, env } = setup("viable", "hot", 80)
    db.exec("UPDATE leads SET status='follow_up',financial_pending=1")
    await autoReply(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,financial_pending,ai_score FROM leads").get()).toMatchObject({
      status: "hot", financial_pending: 0, ai_score: 80,
    })
    db.close()
  })

  it("promove lead qualificado quando prontidão, pontuação e pagamento atendem aos critérios", async () => {
    const { db, env } = setup("viable", "qualified", 80, "ready_now")
    await autoReply(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,ai_score FROM leads").get()).toMatchObject({
      status: "hot", ai_score: 80,
    })
    db.close()
  })

  it("não mantém lead quente sem prontidão concreta, mesmo com pontuação alta", async () => {
    const { db, env } = setup("viable", "hot", 90, "considering")
    await autoReply(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,ai_score FROM leads").get()).toMatchObject({
      status: "qualified", ai_score: 69,
    })
    db.close()
  })

  it("preserva o status escolhido manualmente mesmo após nova classificação da IA", async () => {
    const { db, env } = setup("viable", "cold", 20, "unknown")
    db.exec(`
      UPDATE leads SET status='hot' WHERE id='lead';
      INSERT INTO lead_status_history(id,organization_id,lead_id,from_status,to_status,changed_by)
        VALUES('manual-status','org','lead','qualified','hot','agent');
    `)
    await autoReply(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,ai_score FROM leads").get()).toMatchObject({
      status: "hot", ai_score: 20,
    })
    db.close()
  })

  it("mantém pendência se não houver alternativa viável identificada", async () => {
    const { db, env } = setup("unknown", "hot", 90)
    db.exec("UPDATE leads SET status='follow_up',financial_pending=1")
    await autoReply(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,financial_pending,ai_score FROM leads").get()).toMatchObject({
      status: "follow_up", financial_pending: 1, ai_score: 69,
    })
    db.close()
  })

  it("aplica a mesma regra ao classificar sem responder", async () => {
    const { db, env } = setup()
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({
        status: "hot", score: 90, summary: "Sem alternativa viável", productInterest: null,
        mainInterest: null, budgetRange: null, paymentMethod: null, purchaseTimeline: null,
        purchaseReadiness: "ready_now", paymentViability: "blocked",
      }) }] }],
    }))))
    await classifyLead(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,financial_pending,ai_score FROM leads").get()).toMatchObject({
      status: "follow_up", financial_pending: 1, ai_score: 69,
    })
    db.close()
  })

  it("classifica como quente um lead pronto para comprar com pontuação e pagamento viável", async () => {
    const { db, env } = setup()
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({
        status: "qualified", score: 82, summary: "Pronto para concluir a compra",
        productInterest: null, mainInterest: null, budgetRange: null, paymentMethod: null,
        purchaseTimeline: "Esta semana", purchaseReadiness: "ready_now", paymentViability: "viable",
      }) }] }],
    }))))
    await classifyLead(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,ai_score FROM leads").get()).toMatchObject({
      status: "hot", ai_score: 82,
    })
    db.close()
  })

  it("preserva status manual durante a classificação sem resposta", async () => {
    const { db, env } = setup()
    db.exec(`
      UPDATE leads SET status='cold' WHERE id='lead';
      INSERT INTO lead_status_history(id,organization_id,lead_id,from_status,to_status,changed_by)
        VALUES('manual-status','org','lead','qualified','cold','agent');
    `)
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({
        status: "hot", score: 90, summary: "Pronto para comprar",
        productInterest: null, mainInterest: null, budgetRange: null, paymentMethod: null,
        purchaseTimeline: "Hoje", purchaseReadiness: "ready_now", paymentViability: "viable",
      }) }] }],
    }))))
    await classifyLead(env, "org", "conv", "wamid")
    expect(db.prepare("SELECT status,ai_score FROM leads").get()).toMatchObject({
      status: "cold", ai_score: 90,
    })
    db.close()
  })

  it("usa as instruções comerciais da empresa na classificação separada", async () => {
    const { db, env } = setup()
    db.exec("UPDATE ai_settings SET instructions='Financiamento Sicredi sujeito a análise; restrição impede essa modalidade.' WHERE organization_id='org'")
    const fetchMock = vi.mocked(fetch)
    await classifyLead(env, "org", "conv", "wamid")
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(request.instructions).toContain("Financiamento Sicredi sujeito a análise")
    expect(request.instructions).toContain("Não classifique como quente")
    expect(request.instructions).toContain("America/Sao_Paulo")
    db.close()
  })
})
