import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Env, Session } from "../worker/index"
import { aiRoutes } from "../worker/ai"

function setup() {
  const db = new DatabaseSync(":memory:")
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))
  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES('org','GoO','goo');
    INSERT INTO users(id,email,name,password_hash,password_salt)
      VALUES('admin','admin@example.com','Admin','hash','salt');
    INSERT INTO organization_members(organization_id,user_id,role)
      VALUES('org','admin','admin');
    INSERT INTO subscriptions(id,organization_id,status,plan,period_ends_at)
      VALUES('sub','org','active','scale',datetime('now','+30 days'));
  `)
  const env = {
    OPENAI_API_KEY: "test-key",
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
  } as unknown as Env
  const auth: Session = { userId: "admin", organizationId: "org", role: "admin" }
  const call = (method: string, body?: unknown, path = "/api/ai/settings") => {
    const url = new URL(`https://example.com${path}`)
    const request = new Request(url, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    })
    return aiRoutes(request, env, url, auth)
  }
  return { db, call }
}

describe("consentimento de processamento de mídia", () => {
  it("supports silent lead classification without enabling AI replies", async () => {
    const { db, call } = setup()

    await call("PUT", { enabled: true, leadClassificationEnabled: true })
    expect(db.prepare("SELECT enabled,lead_classification_enabled FROM ai_settings").get())
      .toMatchObject({ enabled: 0, lead_classification_enabled: 1 })
    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: { enabled: false, leadClassificationEnabled: true },
    })

    await call("PUT", { enabled: true, leadClassificationEnabled: false })
    expect(db.prepare("SELECT enabled,lead_classification_enabled FROM ai_settings").get())
      .toMatchObject({ enabled: 1, lead_classification_enabled: 0 })
    db.close()
  })

  it("configura sequência e inclusão de conversas existentes por empresa", async () => {
    const { db, call } = setup()
    expect(await (await call("GET"))?.json()).toMatchObject({ settings: { followupSequenceEnabled: false, followupIncludeExisting: false } })
    await call("PUT", { enabled: true, followupEnabled: true, followupSequenceEnabled: true, followupIncludeExisting: true, financingPrivateHandoffEnabled: true })
    expect(await (await call("GET"))?.json()).toMatchObject({ settings: { followupSequenceEnabled: true, followupIncludeExisting: true, financingPrivateHandoffEnabled: true } })
    await call("PUT", { enabled: true })
    expect(await (await call("GET"))?.json()).toMatchObject({ settings: { followupSequenceEnabled: true, followupIncludeExisting: true, financingPrivateHandoffEnabled: true } })
    db.close()
  })

  it("ativa retomadas apenas para novas interações e mantém a data em salvamentos posteriores", async () => {
    const { db, call } = setup()
    expect(await (await call("GET"))?.json()).toMatchObject({ settings: { followupEnabled: false } })
    await call("PUT", { enabled: true, followupEnabled: true })
    const first = db.prepare("SELECT followup_enabled enabled,followup_enabled_at at FROM ai_settings").get() as { enabled: number; at: string }
    expect(first).toMatchObject({ enabled: 1, at: expect.any(String) })
    await call("PUT", { enabled: true })
    expect(db.prepare("SELECT followup_enabled enabled,followup_enabled_at at FROM ai_settings").get()).toEqual(first)
    await call("PUT", { enabled: true, followupEnabled: false })
    expect(db.prepare("SELECT followup_enabled enabled,followup_enabled_at at FROM ai_settings").get()).toEqual({ enabled: 0, at: null })
    db.close()
  })

  it("ativa fotos de recomendações por empresa e preserva a opção em clientes antigos", async () => {
    const { db, call } = setup()
    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: { recommendedProductPhotoEnabled: false },
    })
    await call("PUT", { assistantName: "Theo", recommendedProductPhotoEnabled: true })
    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: { recommendedProductPhotoEnabled: true },
    })
    await call("PUT", { assistantName: "Theo" })
    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: { recommendedProductPhotoEnabled: true },
    })
    await call("PUT", { assistantName: "Theo", recommendedProductPhotoEnabled: false })
    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: { recommendedProductPhotoEnabled: false },
    })
    db.close()
  })

  it("começa desligado e só ativa por opção explícita da empresa", async () => {
    const { db, call } = setup()

    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: { mediaProcessingEnabled: false },
    })

    await call("PUT", {
      enabled: true,
      assistantName: "Theo",
      instructions: "",
      mediaProcessingEnabled: true,
    })
    expect(db.prepare("SELECT media_processing_enabled FROM ai_settings WHERE organization_id='org'").get())
      .toMatchObject({ media_processing_enabled: 1 })

    await call("PUT", {
      enabled: true,
      assistantName: "Theo",
      instructions: "",
      mediaProcessingEnabled: false,
    })
    expect(db.prepare("SELECT media_processing_enabled FROM ai_settings WHERE organization_id='org'").get())
      .toMatchObject({ media_processing_enabled: 0 })
    db.close()
  })

  it("salva o perfil do agente e registra FAQs como fonte de conhecimento", async () => {
    const { db, call } = setup()
    await call("PUT", {
      enabled: true,
      assistantName: "Theo",
      instructions: "Ser cordial.",
      responseStyle: "creative",
      businessDescription: "Loja de scooters elétricas.",
      language: "pt-BR",
    })
    expect(await (await call("GET"))?.json()).toMatchObject({
      settings: {
        responseStyle: "creative",
        businessDescription: "Loja de scooters elétricas.",
        language: "pt-BR",
      },
    })

    const created = await call(
      "POST",
      { question: "Qual o prazo?", answer: "Consulte nossa equipe." },
      "/api/ai/knowledge/faq",
    )
    expect(created?.status).toBe(201)
    expect(
      db.prepare("SELECT source_type,question,answer FROM ai_knowledge").get(),
    ).toMatchObject({
      source_type: "faq",
      question: "Qual o prazo?",
      answer: "Consulte nossa equipe.",
    })
    db.close()
  })

  it("recusa importação de página não segura sem fazer requisição externa", async () => {
    const { db, call } = setup()
    const response = await call(
      "POST",
      { url: "http://localhost/private" },
      "/api/ai/knowledge/website",
    )
    expect(response?.status).toBe(400)
    expect(db.prepare("SELECT COUNT(*) count FROM ai_knowledge").get()).toMatchObject({ count: 0 })
    db.close()
  })
})
