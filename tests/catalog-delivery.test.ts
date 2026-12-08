import { DatabaseSync } from "node:sqlite"

import { readdirSync, readFileSync } from "node:fs"

import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { Env, Session } from "../worker/index"
import worker from "../worker/index"

import {
  catalogRoutes,
  queueCatalogDelivery,
  processPendingCatalogDeliveries,
  processPendingProductVideos,
  queueProductVideo,
  recoverUnqueuedCatalogDeliveries,
  runCatalogTool,
  sendCatalog,
} from "../worker/catalog"

import { sendFile, sendText } from "../worker/whatsapp"

vi.mock("../worker/whatsapp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/whatsapp")>()

  return { ...actual, sendFile: vi.fn(), sendText: vi.fn() }
})

function setup() {
  const db = new DatabaseSync(":memory:")

  const files = new Map<string, Uint8Array>()

  for (const file of readdirSync("migrations")

    .filter((name) => name.endsWith(".sql"))

    .sort())
    db.exec(readFileSync(join("migrations", file), "utf8"))

  db.exec(`
    INSERT INTO organizations(id,name,slug) VALUES
      ('org','GoO Elétricos Itajubá','goo'),
      ('org-other','Outra empresa','outra');
    INSERT INTO contacts(id,organization_id,phone_e164) VALUES('contact','org','15551234567');
    INSERT INTO integrations(id,organization_id,provider) VALUES('integration','org','meta_whatsapp');
    INSERT INTO conversations(id,organization_id,contact_id,integration_id) VALUES('conv','org','contact','integration');
  `)

  const env = {
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []

        return {
          sql,

          args,

          bind(...values: unknown[]) {
            args = values

            this.args = values

            return this
          },

          async first() {
            return db.prepare(sql).get(...args as never[])
          },

          async all() {
            return { results: db.prepare(sql).all(...args as never[]) }
          },

          async run() {
            const result = db.prepare(sql).run(...args as never[])

            return { meta: { changes: Number(result.changes) } }
          },
        }
      },

      async batch(statements: Array<{ sql: string; args: unknown[] }>) {
        return statements.map((statement) => {
          const result = db

            .prepare(statement.sql)

            .run(...statement.args as never[])

          return { meta: { changes: Number(result.changes) } }
        })
      },
    },

    CATALOG: {
      async put(key: string, value: Uint8Array) {
        files.set(key, value)
      },
      async delete(key: string | string[]) {
        for (const item of Array.isArray(key) ? key : [key]) files.delete(item)
      },
      async get(key: string) {
        const bytes = files.get(key)

        if (!bytes) return null

        return {
          async arrayBuffer() {
            return bytes.slice().buffer
          },
        }
      },
    },
  } as unknown as Env

  return { db, env, files }
}

function addProduct(
  db: DatabaseSync,

  id: string,

  organizationId: string,

  options: {
    status?: "approved" | "draft" | "rejected"

    authorized?: number

    availability?: "in_stock" | "out_of_stock" | "unknown"
  } = {},
) {
  db.prepare(
    `INSERT INTO catalog_products(
      id,organization_id,name,model,status,authorized_for_sale,availability,
      description,specs,price_text,sale_price_text
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,

    organizationId,

    `Scooter ${id}`,

    id,

    options.status ?? "approved",

    options.authorized ?? 1,

    options.availability ?? "unknown",

    `Descrição comercial verificada ${id}`,

    JSON.stringify([{ label: "Autonomia", value: "50 km" }]),

    "R$ 10.000",

    "R$ 9.500",
  )
}

function addImage(
  db: DatabaseSync,

  productId: string,

  key: string,

  organizationId = "org",
) {
  db.prepare(
    `INSERT INTO catalog_images(
      id,organization_id,product_id,r2_key,mime,size,is_primary
    ) VALUES(?,?,?,?,?,?,1)`,
  ).run(`image-${productId}`, organizationId, productId, key, "image/png", 4)
}

function mockAcceptedMessages() {
  const textMock = vi.mocked(sendText)

  const fileMock = vi.mocked(sendFile)

  textMock.mockReset()

  fileMock.mockReset()

  textMock.mockImplementation(async () => {
    return new Response(
      JSON.stringify({ messageId: `text-${textMock.mock.calls.length}` }),

      { status: 200 },
    )
  })

  fileMock.mockImplementation(async () => {
    return new Response(
      JSON.stringify({ messageId: `image-${fileMock.mock.calls.length}` }),

      { status: 200 },
    )
  })

  return { textMock, fileMock }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("envio integral do catálogo aprovado", () => {
  it("envia menus após o catálogo com todos os modelos autorizados, divididos em listas de dez", async () => {
    const { db, env } = setup()
    const definition = { nodes: [
      { id: "trigger", type: "trigger", kind: "message_received", config: { catalogModelMenu: true } },
      { id: "stop", type: "action", kind: "stop", config: {} },
    ], edges: [{ id: "edge", source: "trigger", target: "stop" }] }
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('flow','org','Fluxo','active',?,?)")
      .run(JSON.stringify(definition), JSON.stringify(definition))
    for (let index = 1; index <= 11; index++) addProduct(db, `MODELO-${index}`, "org")
    addProduct(db, "NAO-AUTORIZADO", "org", { authorized: 0 })
    addProduct(db, "OUTRA-EMPRESA", "org-other")
    const { textMock } = mockAcceptedMessages()
    await queueCatalogDelivery(env, "org", "conv", "menu-inbound")
    db.prepare("UPDATE catalog_products SET model='RENOMEADO' WHERE id='MODELO-1'").run()
    await processPendingCatalogDeliveries(env, "org", "conv", 1)

    const calls = textMock.mock.calls
    const menus = calls.filter((call) => call[4]?.list)
    expect(menus).toHaveLength(2)
    expect(calls.slice(-2)).toEqual(menus)
    const rows = menus.flatMap((call) => call[4]!.list!.rows)
    expect(rows).toHaveLength(11)
    expect(new Set(rows.map((row) => row.id)).size).toBe(11)
    for (let index = 1; index <= 11; index++)
      expect(rows.some((row) => row.title.includes(`MODELO-${index}`))).toBe(true)
    expect(String(menus[0]![3])).toContain("digite o nome")
    const beforeSend = menus[0]![4]!.beforeSend!
    db.prepare("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status) VALUES('inbound','org','conv','menu-inbound','inbound','text','catálogo','received')").run()
    expect(await beforeSend("menu-message")).toBe(true)
    db.prepare("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status) VALUES('new','org','conv','new-inbound','inbound','text','quero outro','received')").run()
    expect(await beforeSend("menu-message")).toBe(false)
    expect(db.prepare("SELECT status FROM catalog_delivery_jobs").get()).toMatchObject({ status: "completed" })
    db.close()
  })

  it("deixa a falha do menu explícita e não reenvia automaticamente um resultado incerto", async () => {
    const { db, env } = setup()
    const definition = { nodes: [
      { id: "trigger", type: "trigger", kind: "message_received", config: { catalogModelMenu: true } },
      { id: "stop", type: "action", kind: "stop", config: {} },
    ], edges: [{ id: "edge", source: "trigger", target: "stop" }] }
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('flow','org','Fluxo','active',?,?)")
      .run(JSON.stringify(definition), JSON.stringify(definition))
    addProduct(db, "MODELO", "org")
    const { textMock } = mockAcceptedMessages()
    textMock.mockImplementation(async (_env, _auth, _conversation, _text, options) =>
      options?.list ? new Response(JSON.stringify({ error: "Resultado incerto" }), { status: 502 })
        : new Response(JSON.stringify({ messageId: "product-message" }), { status: 200 }),
    )
    await queueCatalogDelivery(env, "org", "conv", "failure-inbound")
    await processPendingCatalogDeliveries(env, "org", "conv", 1)
    expect(db.prepare("SELECT status,error_summary FROM catalog_delivery_jobs").get()).toMatchObject({
      status: "needs_review", error_summary: "Menu de modelos: Resultado incerto",
    })
    expect(db.prepare("SELECT ai_catalog_status FROM conversations WHERE id='conv'").get()).toMatchObject({ ai_catalog_status: "FALHOU" })
    await processPendingCatalogDeliveries(env, "org", "conv", 1)
    expect(textMock.mock.calls.filter((call) => call[4]?.list)).toHaveLength(1)
    db.close()
  })

  it("cadastra um vídeo MP4 por produto com isolamento e validação", async () => {
    const { db, env, files } = setup()
    addProduct(db, "PIX", "org")
    const auth = { userId: "user", organizationId: "org", role: "admin" } as Session
    const upload = async (bytes: Uint8Array, mime = "video/mp4", session = auth) => {
      const body = new FormData()
      body.set("file", new File([bytes], "video.mp4", { type: mime }))
      const request = new Request("https://example.com/api/catalog/products/PIX/video", { method: "POST", body })
      return catalogRoutes(request, env, new URL(request.url), session)
    }
    expect((await upload(Uint8Array.of(1, 2, 3)))?.status).toBe(415)
    expect((await upload(Uint8Array.of(0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109)))?.status).toBe(201)
    expect(files.size).toBe(1)
    expect((await upload(Uint8Array.of(0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109)))?.status).toBe(409)
    expect((await upload(Uint8Array.of(0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109), "video/mp4", { ...auth, organizationId: "org-other" }))?.status).toBe(404)
    const id = (db.prepare("SELECT id FROM catalog_videos").get() as { id: string }).id
    const request = new Request(`https://example.com/api/catalog/videos/${id}`, { method: "DELETE" })
    expect((await catalogRoutes(request, env, new URL(request.url), auth))?.status).toBe(200)
    expect(files.size).toBe(0)
    db.close()
  })

  it("aceita MP4 sem MIME informado pelo celular e mantém o limite de 16 MB", async () => {
    const { db, env } = setup()
    addProduct(db, "PIX", "org")
    addProduct(db, "OUTRO", "org")
    const auth = { userId: "user", organizationId: "org", role: "admin" } as Session
    const upload = async (file: File, product = "PIX") => {
      const body = new FormData()
      body.set("file", file)
      const request = new Request(`https://example.com/api/catalog/products/${product}/video`, { method: "POST", body })
      return catalogRoutes(request, env, new URL(request.url), auth)
    }
    const mp4 = new Uint8Array(16 * 1024 * 1024)
    mp4.set([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109])
    expect((await upload(new File([mp4], "video.mov", { type: "video/quicktime" })))?.status).toBe(415)
    const quicktime = Uint8Array.of(0, 0, 0, 12, 102, 116, 121, 112, 113, 116, 32, 32)
    expect((await upload(new File([quicktime], "video.mp4", { type: "video/quicktime" })))?.status).toBe(415)
    expect((await upload(new File([new Uint8Array(mp4.length + 1)], "video.mp4", { type: "application/octet-stream" })))?.status).toBe(413)
    expect((await upload(new File([mp4.slice(0, 12)], "video.mp4", { type: "video/quicktime" }), "OUTRO"))?.status).toBe(201)
    expect((await upload(new File([mp4], "VIDEO.MP4", { type: "application/octet-stream" })))?.status).toBe(201)
    db.close()
  })

  it("envia o vídeo uma vez por conversa e permite novo pedido explícito", async () => {
    const { db, env, files } = setup()
    addProduct(db, "PIX", "org")
    db.prepare("INSERT INTO catalog_videos(id,organization_id,product_id,r2_key,size) VALUES('video','org','PIX','key',4)").run()
    files.set("key", Uint8Array.of(1, 2, 3, 4))
    const { fileMock } = mockAcceptedMessages()
    expect(await queueProductVideo(env, "org", "conv", "first", "PIX", false)).toBe("queued")
    expect(await queueProductVideo(env, "org", "conv", "second", "PIX", false)).toBe("already")
    expect(await queueProductVideo(env, "org", "conv", "second", "PIX", true)).toBe("already")
    await processPendingProductVideos(env)
    expect(fileMock).toHaveBeenCalledTimes(1)
    expect(fileMock.mock.calls[0]?.[3]).toMatchObject({ type: "video/mp4" })
    expect(db.prepare("SELECT status FROM catalog_video_deliveries").get()).toMatchObject({ status: "sent" })
    expect(await queueProductVideo(env, "org", "conv", "third", "PIX", false)).toBe("already")
    expect(await queueProductVideo(env, "org", "conv", "fourth", "PIX", true)).toBe("queued")
    expect(await queueProductVideo(env, "org", "conv", "fourth", "PIX", true)).toBe("already")
    await processPendingProductVideos(env)
    expect(fileMock).toHaveBeenCalledTimes(2)
    db.close()
  })

  it("não envia modelos ambíguos, não autorizados ou sem vídeo e não repete resultado incerto", async () => {
    const { db, env, files } = setup()
    addProduct(db, "PIX", "org")
    addProduct(db, "OUTRO", "org", { authorized: 0 })
    expect(await queueProductVideo(env, "org", "conv", "first", "PIX", false)).toBe("unavailable")
    expect(await queueProductVideo(env, "org", "conv", "first", "OUTRO", false)).toBe("ambiguous")
    expect(await queueProductVideo(env, "org", "conv", "first", "PIX desconhecido", false)).toBe("ambiguous")
    db.prepare("INSERT INTO catalog_videos(id,organization_id,product_id,r2_key,size) VALUES('video','org','PIX','key',4)").run()
    files.set("key", Uint8Array.of(1, 2, 3, 4))
    vi.mocked(sendFile).mockResolvedValue(new Response(JSON.stringify({ error: "Resultado incerto" }), { status: 502 }))
    await queueProductVideo(env, "org", "conv", "first", "PIX", false)
    await processPendingProductVideos(env)
    expect(db.prepare("SELECT status FROM catalog_video_deliveries").get()).toMatchObject({ status: "needs_review" })
    expect(await queueProductVideo(env, "org", "conv", "second", "PIX", false)).toBe("already")
    await processPendingProductVideos(env)
    expect(sendFile).toHaveBeenCalledTimes(1)
    db.close()
  })

  it("não reenvia automaticamente um job interrompido depois de iniciado", async () => {
    const { db, env } = setup()
    addProduct(db, "PIX", "org")
    db.prepare("INSERT INTO catalog_videos(id,organization_id,product_id,r2_key,size) VALUES('video','org','PIX','key',4)").run()
    await queueProductVideo(env, "org", "conv", "first", "PIX", false)
    db.exec("UPDATE catalog_video_deliveries SET status='processing',locked_until=datetime('now','-1 minute')")
    await processPendingProductVideos(env)
    expect(db.prepare("SELECT status FROM catalog_video_deliveries").get()).toMatchObject({ status: "needs_review" })
    expect(sendFile).not.toHaveBeenCalled()
    db.close()
  })

  it("processa o catálogo enfileirado pelo cron, sem depender do webhook", async () => {
    const { db, env, files } = setup()
    addProduct(db, "CRON-1", "org")
    addProduct(db, "CRON-2", "org")
    addImage(db, "CRON-1", "cron-photo")
    files.set("cron-photo", Uint8Array.of(1, 2, 3, 4))
    const { textMock, fileMock } = mockAcceptedMessages()
    await queueCatalogDelivery(env, "org", "conv", "cron-inbound")

    const tasks: Promise<unknown>[] = []
    worker.scheduled(
      { cron: "* * * * *", scheduledTime: 60_000, noRetry() {} },
      env,
      { waitUntil(task: Promise<unknown>) { tasks.push(task) }, passThroughOnException() {} } as ExecutionContext,
    )
    await Promise.all(tasks)

    expect(textMock).toHaveBeenCalledTimes(2)
    expect(fileMock).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT status FROM catalog_delivery_jobs").get()).toMatchObject({ status: "completed" })
    db.close()
  })

  it("envia apenas a foto principal do modelo recomendado e não aceita correspondência parcial", async () => {
    const { db, env, files } = setup()
    addProduct(db, "PIX", "org")
    addProduct(db, "BLOQUEADO", "org", { authorized: 0 })
    addImage(db, "PIX", "primary")
    db.exec("INSERT INTO catalog_images(id,organization_id,product_id,r2_key,mime,size,is_primary) VALUES('second','org','PIX','second','image/png',4,0)")
    files.set("primary", new Uint8Array([1, 2, 3, 4]))
    files.set("second", new Uint8Array([1, 2, 3, 4]))
    const { fileMock } = mockAcceptedMessages()
    const state = { sentImages: new Set<string>(), attemptedImages: new Set<string>(), imageFailures: new Map<string, string>(), inboundExternalId: "inbound" }

    expect(await runCatalogTool(env, "org", "conv", "enviarFotoProdutoRecomendado", { busca: "PIX", quantidade: 1 }, state))
      .toMatchObject({ modelo: "PIX", enviadas: 1 })
    expect(fileMock).toHaveBeenCalledOnce()
    expect((fileMock.mock.calls[0]?.[3] as File).name).toBe("PIX-1.png")
    expect(await runCatalogTool(env, "org", "conv", "enviarFotoProdutoRecomendado", { busca: "PIX inexistente", quantidade: 1 }, state))
      .toMatchObject({ encontrado: false })
    expect(await runCatalogTool(env, "org", "conv", "enviarFotoProdutoRecomendado", { busca: "BLOQUEADO", quantidade: 1 }, state))
      .toMatchObject({ autorizado: false })
    expect(await runCatalogTool(env, "org", "conv", "enviarFotoProdutoRecomendado", { busca: "PIX", quantidade: 1 }, state))
      .toMatchObject({ enviadas: 0, jaEnviadasNestaResposta: 1 })
    expect(fileMock).toHaveBeenCalledOnce()
    db.close()
  })

  it("salva, edita e remove o valor total no cartão sem alterar as parcelas", async () => {
    const { db, env } = setup()
    db.exec("INSERT INTO users(id,email,name,password_hash,password_salt) VALUES('user','user@example.test','Usuário','hash','salt')")
    const auth: Session = { userId: "user", organizationId: "org", role: "admin" }
    const call = (path: string, method: string, body?: object) => {
      const url = new URL(`https://example.test${path}`)
      return catalogRoutes(new Request(url, {
        method,
        headers: { "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }), env, url, auth)
    }

    const created = await call("/api/catalog/products", "POST", {
      name: "Scooter", model: "TESTE", cardInstallments: "12",
      cardInstallmentText: "R$ 100,00", cardTotalText: "R$ 1.250,00",
    })
    expect(created?.status).toBe(201)
    const { id } = await created!.json() as { id: string }
    const listed = await call("/api/catalog/products", "GET")
    expect(await listed!.json()).toMatchObject({
      products: [{ cardInstallments: "12", cardInstallmentText: "R$ 100,00", cardTotalText: "R$ 1.250,00" }],
    })
    expect(await runCatalogTool(env, "org", "conv", "consultarProduto", { busca: "TESTE" }, {
      sentImages: new Set(), attemptedImages: new Set(), imageFailures: new Map(),
    })).toMatchObject({ precoCartao: "12x de R$ 100,00 no cartão", precoTotalCartao: "R$ 1.250,00" })

    expect((await call(`/api/catalog/products/${id}`, "PUT", { cardTotalText: "R$ 1.300,00" }))?.status).toBe(200)
    expect(db.prepare("SELECT card_total_text,card_installments FROM catalog_products WHERE id=?").get(id))
      .toMatchObject({ card_total_text: "R$ 1.300,00", card_installments: "12" })
    expect((await call(`/api/catalog/products/${id}`, "PUT", { cardTotalText: "" }))?.status).toBe(200)
    expect(db.prepare("SELECT card_total_text FROM catalog_products WHERE id=?").get(id))
      .toMatchObject({ card_total_text: null })
    db.close()
  })

  it("salva uma condição por produto, permite alterá-la e rejeita opções inválidas", async () => {
    const { db, env } = setup()
    db.exec("INSERT INTO users(id,email,name,password_hash,password_salt) VALUES('user','user@example.test','Usuário','hash','salt')")
    const auth: Session = { userId: "user", organizationId: "org", role: "admin" }
    const call = (path: string, method: string, body?: object) => {
      const url = new URL(`https://example.test${path}`)
      return catalogRoutes(new Request(url, {
        method, headers: { "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }), env, url, auth)
    }

    expect((await call("/api/catalog/products", "POST", { name: "Inválido", model: "X", cardInterestType: "both" }))?.status).toBe(400)
    const created = await call("/api/catalog/products", "POST", {
      name: "Scooter", model: "TESTE", cardInterestType: "no_interest",
    })
    expect(created?.status).toBe(201)
    const { id } = await created!.json() as { id: string }
    expect(await (await call("/api/catalog/products", "GET"))!.json()).toMatchObject({
      products: [{ cardInterestType: "no_interest" }],
    })
    expect(await runCatalogTool(env, "org", "conv", "consultarProduto", { busca: "TESTE" }, {
      sentImages: new Set(), attemptedImages: new Set(), imageFailures: new Map(),
    })).toMatchObject({ condicaoParcelamentoCartao: "Sem juros" })

    expect((await call(`/api/catalog/products/${id}`, "PUT", { cardInterestType: "machine_fee" }))?.status).toBe(200)
    expect((await call(`/api/catalog/products/${id}`, "PUT", { cardInterestType: "both" }))?.status).toBe(400)
    expect(db.prepare("SELECT card_interest_type FROM catalog_products WHERE id=?").get(id))
      .toMatchObject({ card_interest_type: "machine_fee" })
    expect((await call(`/api/catalog/products/${id}`, "PUT", { cardInterestType: null }))?.status).toBe(200)
    expect(db.prepare("SELECT card_interest_type FROM catalog_products WHERE id=?").get(id))
      .toMatchObject({ card_interest_type: null })
    db.close()
  })

  it("inclui parcelas e total cadastrados no catálogo manual e automático", async () => {
    const { db, env } = setup()
    addProduct(db, "CARTAO", "org")
    db.exec("UPDATE catalog_products SET card_installments='12',card_installment_text='R$ 100,00',card_total_text='R$ 1.250,00',card_interest_type='no_interest' WHERE id='CARTAO'")
    const { textMock } = mockAcceptedMessages()

    await sendCatalog(env, { userId: "user", organizationId: "org", role: "admin" }, "conv", ["CARTAO"])
    db.exec("UPDATE catalog_products SET card_interest_type='machine_fee' WHERE id='CARTAO'")
    await queueCatalogDelivery(env, "org", "conv", "inbound-card")
    await processPendingCatalogDeliveries(env, "org", "conv", 1)

    expect(textMock).toHaveBeenCalledTimes(2)
    for (const call of textMock.mock.calls) {
      expect(call[3]).toContain("Cartão: 12x de R$ 100,00")
      expect(call[3]).toContain("Total no cartão: R$ 1.250,00")
    }
    expect(textMock.mock.calls[0]![3]).toContain("Condição no cartão: Sem juros")
    expect(textMock.mock.calls[1]![3]).toContain("Condição no cartão: Com pequena taxa de juros da máquina")
    db.close()
  })

  it("lista somente modelos aprovados e autorizados da empresa, independentemente do estoque", async () => {
    const { db, env } = setup()
    addProduct(db, "SEM-ESTOQUE", "org", { availability: "out_of_stock" })
    addProduct(db, "NAO-CONFIRMADO", "org", { availability: "unknown" })
    addProduct(db, "RASCUNHO", "org", { status: "draft" })
    addProduct(db, "REJEITADO", "org", { status: "rejected" })
    addProduct(db, "NAO-AUTORIZADO", "org", { authorized: 0 })
    addProduct(db, "OUTRA-EMPRESA", "org-other")

    const result = await runCatalogTool(env, "org", "conv", "listarModelosCatalogo", {}, {
      sentImages: new Set(),
      attemptedImages: new Set(),
      imageFailures: new Map(),
    })
    expect(result).toEqual({
      modelos: expect.arrayContaining([
        expect.objectContaining({ modelo: "SEM-ESTOQUE", estoque: expect.stringContaining("sem estoque") }),
        expect.objectContaining({ modelo: "NAO-CONFIRMADO", estoque: expect.stringContaining("não confirmado") }),
      ]),
    })
    expect((result as { modelos: unknown[] }).modelos).toHaveLength(2)
    db.close()
  })

  it("envia os 20 aprovados sem exigir estoque ou fotografia e inclui preço, especificações e foto disponível", async () => {
    const { db, env, files } = setup()

    const approvedIds = Array.from(
      { length: 20 },
      (_, index) => `GOO-${index + 1}`,
    )

    for (const [index, id] of approvedIds.entries())
      addProduct(db, id, "org", {
        availability: index < 5 ? "in_stock" : "out_of_stock",
      })

    addProduct(db, "PENDENTE", "org", { status: "draft" })

    addProduct(db, "REPROVADO", "org", { status: "rejected" })

    addProduct(db, "SEM-PERMISSAO", "org", { authorized: 0 })

    addProduct(db, "OUTRA-EMPRESA", "org-other")

    files.set("photo-GOO-1", Uint8Array.from([1, 2, 3, 4]))

    addImage(db, "GOO-1", "photo-GOO-1")

    const { textMock, fileMock } = mockAcceptedMessages()

    const queued = await queueCatalogDelivery(env, "org", "conv", "inbound-20")

    expect(queued).toMatchObject({
      status: "ENVIANDO",

      totalAprovados: 20,

      totalSelecionados: 20,

      totalIncluidos: 20,

      totalLotes: 20,
    })

    await processPendingCatalogDeliveries(env, "org", "conv", 10)

    const sentTexts = textMock.mock.calls.map((call) => String(call[3]))

    expect(sentTexts).toHaveLength(20)

    for (const id of approvedIds)
      expect(sentTexts.join("\n")).toContain(`*${id}*`)

    expect(sentTexts.join("\n")).not.toContain("PENDENTE")

    expect(sentTexts.join("\n")).not.toContain("REPROVADO")

    expect(sentTexts.join("\n")).toContain("R$ 9.500")

    expect(sentTexts.join("\n")).toContain("Autonomia: 50 km")

    expect(fileMock).toHaveBeenCalledOnce()

    expect(fileMock.mock.calls[0]?.[3]).toMatchObject({ type: "image/png" })

    expect(String(fileMock.mock.calls[0]?.[4])).toContain("R$ 9.500")

    expect(
      db.prepare("SELECT status FROM catalog_delivery_jobs").get(),
    ).toMatchObject({ status: "completed" })

    expect(
      db.prepare("SELECT product_ids FROM catalog_delivery_batches").all(),
    ).toHaveLength(20)

    db.close()
  })

  it("envia automaticamente apenas a foto principal de cada produto", async () => {
    const { db, env, files } = setup()
    addProduct(db, "COM-FOTOS", "org")
    addProduct(db, "SEM-FOTO", "org")
    addImage(db, "COM-FOTOS", "principal")
    db.prepare(
      `INSERT INTO catalog_images(id,organization_id,product_id,r2_key,mime,size,position,is_primary)
       VALUES('extra','org','COM-FOTOS','extra','image/png',1,0,0)`,
    ).run()
    files.set("principal", Uint8Array.of(1))
    files.set("extra", Uint8Array.of(2))
    const { textMock, fileMock } = mockAcceptedMessages()

    await queueCatalogDelivery(env, "org", "conv", "inbound-fotos")
    await processPendingCatalogDeliveries(env, "org", "conv", 1)

    expect(textMock).toHaveBeenCalledTimes(2)
    expect(fileMock).toHaveBeenCalledOnce()
    expect(new Uint8Array(await fileMock.mock.calls[0]![3].arrayBuffer())).toEqual(Uint8Array.of(1))
    expect(fileMock.mock.calls[0]![4]).toContain("Foto 1 de 1")
    expect(db.prepare("SELECT status FROM catalog_delivery_jobs").get()).toMatchObject({ status: "completed" })
    db.close()
  })

  it("mantém a foto escolhida ao retentar mesmo se a foto principal mudar", async () => {
    const { db, env, files } = setup()
    addProduct(db, "RETRY-FOTO", "org")
    addImage(db, "RETRY-FOTO", "principal")
    db.prepare(
      `INSERT INTO catalog_images(id,organization_id,product_id,r2_key,mime,size,position,is_primary)
       VALUES('extra','org','RETRY-FOTO','extra','image/png',1,0,0)`,
    ).run()
    files.set("principal", Uint8Array.of(1))
    files.set("extra", Uint8Array.of(2))
    const { fileMock } = mockAcceptedMessages()
    fileMock.mockImplementationOnce(async (_env, _sender, _conversation, _file, _caption, _revision, key) => {
      db.prepare(
        `INSERT INTO messages(id,organization_id,conversation_id,direction,type,status,is_ai,ai_reply_key,error_code)
         VALUES('failed-image','org','conv','outbound','image','failed',1,?,'131000')`,
      ).run(key)
      return new Response(JSON.stringify({ messageId: "failed-image", error: "Erro temporário" }), { status: 500 })
    })

    await queueCatalogDelivery(env, "org", "conv", "inbound-foto-retry")
    await processPendingCatalogDeliveries(env, "org", "conv", 1)
    db.exec("UPDATE catalog_images SET is_primary=CASE WHEN id='extra' THEN 1 ELSE 0 END")
    db.exec("UPDATE catalog_delivery_jobs SET next_attempt_at=datetime('now','-1 seconds')")
    await processPendingCatalogDeliveries(env, "org", "conv", 1)

    expect(fileMock).toHaveBeenCalledTimes(2)
    expect(new Uint8Array(await fileMock.mock.calls[1]![3].arrayBuffer())).toEqual(Uint8Array.of(1))
    expect(fileMock.mock.calls[1]![6]).toContain(":image:image-RETRY-FOTO:attempt:2")
    expect(db.prepare("SELECT status FROM catalog_delivery_jobs").get()).toMatchObject({ status: "completed" })
    db.close()
  })

  it("envia 30 modelos em sequência, inclusive produto fora da lista histórica", async () => {
    const { db, env } = setup()

    const approvedIds = Array.from(
      { length: 29 },
      (_, index) => `MODEL-${index + 1}`,
    )

    approvedIds.push("MODELO-FORA-DA-LISTA")

    for (const [index, id] of approvedIds.entries())
      addProduct(db, id, "org", {
        availability: index < 5 ? "in_stock" : "unknown",
      })

    const { textMock, fileMock } = mockAcceptedMessages()

    const queued = await queueCatalogDelivery(env, "org", "conv", "inbound-30")

    expect(queued).toMatchObject({
      totalAprovados: 30,

      totalSelecionados: 30,

      totalIncluidos: 30,

      totalLotes: 30,
    })

    await processPendingCatalogDeliveries(env, "org", "conv", 10)

    const sentTexts = textMock.mock.calls
      .map((call) => String(call[3]))
      .join("\n")

    for (const id of approvedIds) expect(sentTexts).toContain(`*${id}*`)

    expect(textMock).toHaveBeenCalledTimes(30)

    expect(fileMock).not.toHaveBeenCalled()

    expect(
      db.prepare("SELECT status FROM catalog_delivery_jobs").get(),
    ).toMatchObject({ status: "completed" })

    db.close()
  })

  it("retoma no terceiro produto após rejeição recuperável sem duplicar os anteriores", async () => {
    const { db, env } = setup()

    for (let index = 1; index <= 5; index++)
      addProduct(db, `RETRY-${index}`, "org")

    const textMock = vi.mocked(sendText)

    vi.mocked(sendFile).mockReset()

    textMock.mockReset()

    textMock.mockImplementation(
      async (_env, _sender, _conversation, text, options) => {
        const callNumber = textMock.mock.calls.length

        if (callNumber === 3) {
          const messageId = "failed-third-attempt"

          db.prepare(
            `INSERT INTO messages(
            id,organization_id,conversation_id,direction,type,body,status,is_ai,
            ai_reply_key,error_code
          ) VALUES(?, 'org','conv','outbound','text',?,'failed',1,?,'131000')`,
          ).run(messageId, String(text), options?.aiReplyKey)

          return new Response(
            JSON.stringify({
              messageId,
              error: "Meta recusou temporariamente o item.",
            }),

            { status: 500 },
          )
        }

        return new Response(
          JSON.stringify({ messageId: `accepted-${callNumber}` }),

          { status: 200 },
        )
      },
    )

    await queueCatalogDelivery(env, "org", "conv", "inbound-retry")

    await processPendingCatalogDeliveries(env, "org", "conv", 1)

    expect(textMock).toHaveBeenCalledTimes(3)

    expect(
      db

        .prepare(
          "SELECT status FROM catalog_delivery_batches ORDER BY batch_index",
        )

        .all(),
    ).toEqual([
      { status: "accepted" },

      { status: "accepted" },

      { status: "pending" },

      { status: "pending" },

      { status: "pending" },
    ])

    db.exec(
      "UPDATE catalog_delivery_jobs SET next_attempt_at=datetime('now','-1 seconds')",
    )

    await processPendingCatalogDeliveries(env, "org", "conv", 10)

    expect(textMock).toHaveBeenCalledTimes(6)

    expect(
      textMock.mock.calls.map((call) => call[4]?.aiReplyKey),
    ).toEqual([
      expect.stringContaining(":batch:0:product:RETRY-1:text:0:attempt:1"),

      expect.stringContaining(":batch:1:product:RETRY-2:text:0:attempt:1"),

      expect.stringContaining(":batch:2:product:RETRY-3:text:0:attempt:1"),

      expect.stringContaining(":batch:2:product:RETRY-3:text:0:attempt:2"),

      expect.stringContaining(":batch:3:product:RETRY-4:text:0:attempt:1"),

      expect.stringContaining(":batch:4:product:RETRY-5:text:0:attempt:1"),
    ])

    expect(
      db.prepare("SELECT status FROM catalog_delivery_jobs").get(),
    ).toMatchObject({ status: "completed" })

    db.close()
  })

  it("retoma o catálogo se a saudação foi aceita antes de uma interrupção", async () => {
    const { db, env } = setup()

    addProduct(db, "RECUPERADO", "org")

    db.prepare(
      `UPDATE conversations SET ai_catalog_status='ENVIANDO',
       ai_catalog_source_external_id='inbound-orphan' WHERE id='conv'`,
    ).run()

    db.prepare(
      `INSERT INTO messages(
        id,organization_id,conversation_id,direction,type,body,status,is_ai,ai_reply_key
      ) VALUES('welcome','org','conv','outbound','text','Saudação','accepted',1,
        'ai:inbound-orphan:welcome')`,
    ).run()

    const { textMock } = mockAcceptedMessages()

    expect(await recoverUnqueuedCatalogDeliveries(env)).toBe(1)

    await processPendingCatalogDeliveries(env, "org", "conv", 1)

    expect(textMock).toHaveBeenCalledOnce()

    expect(
      db.prepare("SELECT status FROM catalog_delivery_jobs").get(),
    ).toMatchObject({ status: "completed" })

    db.close()
  })

  it("envia manualmente por produto e não cria documentos PDF", async () => {
    const { db, env, files } = setup()

    addProduct(db, "MANUAL", "org")

    files.set("manual-photo", Uint8Array.from([5, 6, 7]))

    addImage(db, "MANUAL", "manual-photo")
    db.prepare(
      `INSERT INTO catalog_images(id,organization_id,product_id,r2_key,mime,size,position,is_primary)
       VALUES('manual-extra','org','MANUAL','manual-extra','image/png',1,1,0)`,
    ).run()
    files.set("manual-extra", Uint8Array.of(8))

    const { textMock, fileMock } = mockAcceptedMessages()

    const result = await sendCatalog(
      env,

      { userId: "user", organizationId: "org", role: "admin" } as Session,

      "conv",

      ["MANUAL"],
    )

    expect(result).toMatchObject({
      status: "ENVIADO",

      totalSelecionados: 1,

      totalIncluidos: 1,

      totalAceitos: 1,
    })

    expect(textMock).toHaveBeenCalledOnce()

    expect(String(textMock.mock.calls[0]?.[3])).toContain("Autonomia: 50 km")

    expect(fileMock).toHaveBeenCalledTimes(2)

    expect(fileMock.mock.calls[0]?.[3]).toMatchObject({ type: "image/png" })

    db.close()
  })
})

describe("menu de continuidade sem IA", () => {
  it.each(["normal", "nova-mensagem", "humano", "bloqueado", "falha"])("só envia o menu depois do catálogo e respeita o estado: %s", async mode => {
    const { db, env } = setup()
    db.prepare("INSERT INTO workflows(id,organization_id,name,status,draft_json,published_json) VALUES('flow','org','Fluxo','active','{}','{}')").run()
    db.prepare("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status) VALUES('inbound','org','conv','start','inbound','text','catálogo','received')").run()
    addProduct(db, "MODELO", "org")
    addProduct(db, "OUTRA-EMPRESA", "org-other")
    const { textMock } = mockAcceptedMessages()
    const menu = { workflowId: "flow", text: "Como deseja continuar?", button: "Ver opções", rows: [{ id: "pagamento", title: "Pagamento" }] }
    await queueCatalogDelivery(env, "org", "conv", "start", menu)
    expect(textMock).not.toHaveBeenCalled()
    expect(db.prepare("SELECT continuation_menu_json snapshot FROM catalog_delivery_jobs").get()).toMatchObject({ snapshot: JSON.stringify(menu) })
    if (mode === "nova-mensagem") db.prepare("INSERT INTO messages(id,organization_id,conversation_id,external_id,direction,type,body,status) VALUES('new','org','conv','new','inbound','text','oi','received')").run()
    if (mode === "humano") db.exec("UPDATE conversations SET ai_state='HUMANO'")
    if (mode === "bloqueado") db.exec("UPDATE workflows SET status='blocked'")
    if (mode === "falha") textMock.mockImplementation(async () => new Response(JSON.stringify({ error: "Falha de envio" }), { status: 400 }))
    await processPendingCatalogDeliveries(env, "org", "conv", 1)
    const menus = textMock.mock.calls.filter(call => call[4]?.list)
    expect(menus).toHaveLength(mode === "normal" ? 1 : 0)
    if (mode === "normal") {
      expect(textMock.mock.calls.at(-1)?.[3]).toBe(menu.text)
      expect(textMock.mock.calls[0]?.[3]).toContain("MODELO")
      expect(db.prepare("SELECT status FROM catalog_delivery_jobs").get()).toMatchObject({ status: "completed" })
    }
    db.close()
  })
})
