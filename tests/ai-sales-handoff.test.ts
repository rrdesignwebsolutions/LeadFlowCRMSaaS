import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../worker/index"
import { autoReply, requestHuman } from "../worker/ai"
import { sendNotificationEmail } from "../worker/verification"
import {
  catalogEnabled,
  processPendingCatalogDeliveries,
  queueProductVideo,
  runCatalogTool,
  sendCatalog,
} from "../worker/catalog"
import { sendFile, sendText } from "../worker/whatsapp"
import { hasActiveMenuWorkflow } from "../worker/workflows"

vi.mock("../worker/whatsapp", () => ({
  sendText: vi.fn(async () => new Response(null, { status: 200 })),
  sendFile: vi.fn(async () => new Response(null, { status: 200 })),
}))

vi.mock("../worker/catalog", () => ({
  catalogEnabled: vi.fn(async () => false),
  catalogTools: [],
  processPendingCatalogDeliveries: vi.fn(async () => {}),
  queueProductVideo: vi.fn(async () => "queued"),
  runCatalogTool: vi.fn(),
  sendCatalog: vi.fn(async () => ({
    enviadas: 0,
    erro: null,
    status: "ENVIANDO",
    totalSelecionados: 30,
    totalLotes: 8,
  })),
}))

vi.mock("../worker/verification", () => ({
  escapeHtml: (text: string) => text,
  sendNotificationEmail: vi.fn(async () => {}),
}))

vi.mock("../worker/workflows", async (importOriginal) => ({
  ...await importOriginal<typeof import("../worker/workflows")>(),
  hasActiveMenuWorkflow: vi.fn(async () => false),
}))

type TestDecision = {
  reply: string
  recommendedModel?: string | null
  videoModel?: string | null
  videoExplicitRequest?: boolean
  sendCatalogForReview?: boolean
  requestFinancingData?: boolean
  handoff: boolean
  offerSalesperson: boolean
  lead: {
    status: string | null
    score: number | null
    summary: string | null
    productInterest: string | null
    mainInterest: string | null
    budgetRange: string | null
    paymentMethod: string | null
    purchaseTimeline: string | null
    purchaseReadiness: "ready_now" | "considering" | "future" | "unknown"
    paymentViability: "blocked" | "viable" | "unknown"
  }
}

function setup(
  decision: TestDecision,
  inboundCount = 2,
  options: {
    assignedTo?: string
    takenOver?: boolean
    messageType?: string
    messageErrorCode?: string
    messageBody?: string
    contentAvailable?: number
    catalogStatus?: string
    catalogJobStatus?: string | null
    aiState?: string
    organization?: string
    assistantName?: string
    requestedAt?: string | null
    recommendedProductPhotoEnabled?: boolean
    financingPrivateHandoffEnabled?: boolean
  } = {},
) {
  const statements: string[] = []
  const db = {
    prepare(sql: string) {
      return {
        bind() { return this },
        async first() {
          if (sql.includes("FROM ai_settings")) return { enabled: 1, assistant_name: options.assistantName ?? "Ana", instructions: "", recommendedProductPhotoEnabled: options.recommendedProductPhotoEnabled ? 1 : 0, financingPrivateHandoffEnabled: options.financingPrivateHandoffEnabled ? 1 : 0 }
          if (sql.includes("SELECT l.id leadId")) return {
            leadId: "lead", status: "in_service", handoffAt: null, organization: options.organization ?? "Loja",
            contactName: null, attendantName: null, humanActive: null, aiState: options.aiState ?? "IA_ATIVA",
            catalogStatus: options.catalogStatus ?? "ENVIADO", catalogSourceExternalId: null,
            assignedTo: options.assignedTo ?? null, assignmentRevision: 0,
          }
          if (sql.includes("FROM catalog_delivery_jobs"))
            return options.catalogJobStatus
              ? { status: options.catalogJobStatus }
              : null
          if (sql.includes("SELECT ai_catalog_status status FROM conversations")) return { status: options.catalogStatus ?? "ENVIADO" }
          if (sql.includes("SELECT 1 x FROM conversations")) return options.takenOver ? { x: 1 } : null
          if (sql.includes("SELECT direction,external_id externalId")) return { direction: "inbound", externalId: "latest" }
          if (sql.startsWith("SELECT 1 FROM conversations")) return { ok: 1 }
          if (sql.includes("SELECT ct.id contactId")) return {
            contactId: "contact", name: "Cliente", phone: "123", requestedAt: options.requestedAt ?? null,
          }
          return null
        },
        async all() {
          if (sql.includes("SELECT direction,body,type")) return {
            results: Array.from({ length: inboundCount }, (_, index) => ({
              direction: "inbound",
              body: index === 0 ? options.messageBody ?? "Olá" : "Olá",
              type: index === 0 ? options.messageType ?? "text" : "text",
              errorCode: index === 0 ? options.messageErrorCode ?? null : null,
              contentAvailable:
                index === 0
                  ? options.contentAvailable ??
                    (options.messageType === "unsupported" ? 0 : 1)
                  : 1,
              externalId: index === 0 ? "latest" : `previous-${index}`,
            })),
          }
          return { results: [] }
        },
        async run() { statements.push(sql); return { meta: { changes: 1 } } },
        sql,
      }
    },
    async batch(batch: Array<{ sql: string }>) { statements.push(...batch.map((item) => item.sql)); return [] },
  }
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(decision) }] }],
  })))
  vi.stubGlobal("fetch", fetchMock)
  return { env: { DB: db, OPENAI_API_KEY: "test" } as unknown as Env, statements, fetchMock }
}

function decision(overrides: Partial<TestDecision> = {}): TestDecision {
  return {
    reply: "Como posso ajudar?",
    handoff: false,
    offerSalesperson: false,
    lead: {
      status: "hot", score: 70, summary: null, productInterest: null,
      mainInterest: null, budgetRange: null, paymentMethod: null, purchaseTimeline: null,
      purchaseReadiness: "ready_now", paymentViability: "viable",
    },
    ...overrides,
  }
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.mocked(catalogEnabled).mockResolvedValue(false)
  vi.mocked(processPendingCatalogDeliveries).mockResolvedValue(undefined)
  vi.mocked(hasActiveMenuWorkflow).mockResolvedValue(false)
  vi.mocked(sendCatalog).mockResolvedValue({
    enviadas: 0,
    erro: null,
    status: "ENVIANDO",
    totalSelecionados: 30,
    totalLotes: 8,
  })
})

describe("oferta de vendedor pela IA", () => {
  it("transfere antes de pedir dados ao escolher o modelo para financiamento de outra pessoa", async () => {
    const { env, statements, fetchMock } = setup(decision({ requestFinancingData: true }), 2, { financingPrivateHandoffEnabled: true })
    await autoReply(env, "org", "conversation", "latest")
    expect(statements.some((sql) => sql.includes("financing_private_inbound_id=?"))).toBe(true)
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("CPF")
    expect(vi.mocked(sendText).mock.calls[0]?.[4]).toMatchObject({
      financingHandoffInboundId: "latest",
      aiReplyKey: "ai:latest:financing-data",
    })
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(request.instructions).toContain("escolheu o modelo para prosseguir")
  })

  it("enfileira o catálogo pendente para análise após a qualificação, sem outra saudação", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(hasActiveMenuWorkflow).mockResolvedValue(true)
    const { env, fetchMock } = setup(decision({
      reply: "A aprovação depende da análise do banco.",
      sendCatalogForReview: true,
    }), 2, { catalogStatus: "PENDENTE" })

    await autoReply(env, "org", "conversation", "latest")

    expect(sendCatalog).toHaveBeenCalledOnce()
    expect(sendCatalog).toHaveBeenCalledWith(env, expect.objectContaining({ organizationId: "org" }), "conversation", null, expect.objectContaining({ inboundExternalId: "latest" }))
    expect(sendText).toHaveBeenCalledOnce()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("catálogo para você analisar")
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(request.instructions).toContain("financiamento em que a pessoa confirma os critérios")
    expect(request.text.format.schema.required).toContain("sendCatalogForReview")
  })

  it.each(["ENVIADO", "ENVIANDO"])("não reenvia catálogo %s", async (catalogStatus) => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(hasActiveMenuWorkflow).mockResolvedValue(true)
    const { env } = setup(decision({ sendCatalogForReview: true }), 2, { catalogStatus })
    await autoReply(env, "org", "conversation", "latest")
    expect(sendCatalog).not.toHaveBeenCalled()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toBe("Como posso ajudar?")
  })

  it("avisa o cliente e a equipe quando o catálogo não pode ser preparado", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(hasActiveMenuWorkflow).mockResolvedValue(true)
    vi.mocked(sendCatalog).mockResolvedValue({ enviadas: 0, erro: "Catálogo indisponível", status: "FALHOU" })
    const { env, statements } = setup(decision({ sendCatalogForReview: true }), 2, { catalogStatus: "PENDENTE" })
    await autoReply(env, "org", "conversation", "latest")
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("Não consegui preparar o catálogo")
    expect(statements.some((sql) => sql.includes("UPDATE conversations SET human_requested_at"))).toBe(true)
  })

  it("não tenta novamente uma entrega anterior que falhou", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(hasActiveMenuWorkflow).mockResolvedValue(true)
    const { env, statements } = setup(decision({ sendCatalogForReview: true }), 2, { catalogStatus: "FALHOU" })
    await autoReply(env, "org", "conversation", "latest")
    expect(sendCatalog).not.toHaveBeenCalled()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("Não consegui preparar o catálogo anteriormente")
    expect(statements.some((sql) => sql.includes("UPDATE conversations SET human_requested_at"))).toBe(true)
  })

  it("identifica o modelo pedido e enfileira o vídeo independentemente da foto automática", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(queueProductVideo).mockResolvedValue("queued")
    const { env } = setup(decision({ videoModel: "PIX", videoExplicitRequest: false }))
    await autoReply(env, "org", "conversation", "latest")
    expect(queueProductVideo).toHaveBeenCalledWith(env, "org", "conversation", "latest", "PIX", false)
    expect(runCatalogTool).not.toHaveBeenCalled()
  })

  it("informa quando o cliente pede um vídeo não cadastrado", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(queueProductVideo).mockResolvedValue("unavailable")
    const { env } = setup(decision({ videoModel: "PIX", videoExplicitRequest: true }))
    await autoReply(env, "org", "conversation", "latest")
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("não tenho um vídeo cadastrado")
  })

  it("envia a foto principal do modelo recomendado para a preferência do cliente", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(runCatalogTool).mockResolvedValueOnce({ modelo: "PIX", enviadas: 1, erro: null })
    const { env, fetchMock } = setup(decision({ reply: "O PIX é uma opção compacta.", recommendedModel: "PIX" }), 2, { recommendedProductPhotoEnabled: true })

    await autoReply(env, "org", "conversation", "latest")

    expect(runCatalogTool).toHaveBeenCalledWith(
      env, "org", "conversation", "enviarFotoProdutoRecomendado", { busca: "PIX", quantidade: 1 },
      expect.objectContaining({ inboundExternalId: "latest" }),
    )
    expect(vi.mocked(runCatalogTool).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(sendText).mock.invocationCallOrder[0]!)
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toBe("O PIX é uma opção compacta.")
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(request.text.format.schema.required).toContain("recommendedModel")
  })

  it("avisa o cliente e solicita a equipe quando não consegue enviar a foto recomendada", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(runCatalogTool).mockResolvedValueOnce({ modelo: "PIX", enviadas: 0, erro: null })
    const { env, statements } = setup(decision({ reply: "O PIX é uma opção compacta.", recommendedModel: "PIX" }), 2, { recommendedProductPhotoEnabled: true })

    await autoReply(env, "org", "conversation", "latest")

    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("Não consegui enviar a foto")
    expect(statements.some((sql) => sql.includes("UPDATE conversations SET human_requested_at"))).toBe(true)
  })

  it("não envia foto sem recomendação ou quando um atendente assumiu", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    const first = setup(decision({ recommendedModel: null }), 2, { recommendedProductPhotoEnabled: true })
    await autoReply(first.env, "org", "conversation", "latest")
    const second = setup(decision({ recommendedModel: "PIX" }), 2, { takenOver: true, recommendedProductPhotoEnabled: true })
    await autoReply(second.env, "org", "conversation", "latest")
    const disabled = setup(decision({ recommendedModel: "PIX" }))
    await autoReply(disabled.env, "org", "conversation", "latest")
    expect(runCatalogTool).not.toHaveBeenCalled()
  })

  it("enfileira o catálogo após a saudação sem processá-lo na execução do webhook", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    const { env, statements, fetchMock } = setup(decision(), 1, {
      catalogStatus: "PENDENTE",
      assistantName: "Theo",
      organization: "Goo Elétricos",
    })

    expect(await autoReply(env, "org", "conversation", "latest")).toBe(true)

    const calls = vi.mocked(sendText).mock.calls
    expect(calls[0]?.[3]).toBe(
      "Oi! Tudo bem? 😊 Eu sou o Theo, assistente virtual da GoO Elétricos Itajubá! 🛵\n\nVou te enviar nosso catálogo com todas as nossas opções de scooters para você conhecer.\n\nPode olhar com calma! Se tiver alguma dúvida sobre os modelos ou quiser conhecer as formas de pagamento, estou à disposição!",
    )
    expect(calls[0]?.[4]).toEqual({ aiReplyKey: "ai:latest:welcome" })
    expect(sendText.mock.invocationCallOrder[0]).toBeLessThan(
      sendCatalog.mock.invocationCallOrder[0]!,
    )
    expect(sendCatalog).toHaveBeenCalledOnce()
    expect(vi.mocked(sendCatalog).mock.calls[0]).toHaveLength(5)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.[3]).toBe("Como posso ajudar?")
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(processPendingCatalogDeliveries).not.toHaveBeenCalled()
    expect(sendFile).not.toHaveBeenCalled()
    expect(statements.some((sql) => sql.includes("ai_state='HUMANO'"))).toBe(false)
  })

  it("responde sobre financiamento Sicredi depois do catálogo sem reenviar a saudação", async () => {
    const answer =
      "Consegue sim! Trabalhamos com financiamento pela Sicredi em até 36 parcelas, sujeito à análise de crédito. Para solicitar, é necessário nome limpo, sem restrições e bom score. Você está com o nome limpo atualmente?"
    const { env, fetchMock } = setup(
      decision({ reply: answer }),
      2,
      { messageBody: "Eu consigo fazer uma simulação por financiamento?" },
    )

    await autoReply(env, "org", "conversation", "latest")

    expect(sendText).toHaveBeenCalledOnce()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toBe(answer)
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(request.instructions).toContain("Sicredi em até 36 parcelas")
    expect(request.instructions).toContain("nome limpo, sem restrições e bom score")
  })

  it("continua atendendo por texto quando o envio inicial do catálogo falha", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(sendCatalog).mockResolvedValue({
      enviadas: 0,
      erro: "A Meta recusou o envio.",
    })
    const { env, fetchMock } = setup(decision({ reply: "Como posso ajudar?" }), 1, {
      catalogStatus: "PENDENTE",
    })

    expect(await autoReply(env, "org", "conversation", "latest")).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(sendText).toHaveBeenCalledTimes(2)
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(request.input[0].content[0].text).toContain(
      "O catálogo não foi aceito para envio",
    )
  })

  it("ignora a resposta da mensagem antiga e responde a mensagem mais recente", async () => {
    const { env } = setup(decision(), 2)

    expect(await autoReply(env, "org", "conversation", "previous-1")).toBeUndefined()
    expect(sendText).not.toHaveBeenCalled()

    expect(await autoReply(env, "org", "conversation", "latest")).toBe(true)
    expect(sendText).toHaveBeenCalledOnce()
  })

  it("não oferece o botão na primeira resposta, mesmo se a IA o solicitar", async () => {
    const { env } = setup(decision({ offerSalesperson: true }), 1)
    await autoReply(env, "org", "conversation", "latest")
    expect(vi.mocked(sendText).mock.calls[0][4]).toEqual({
      talkButton: false,
      assignmentRevision: 0,
      aiReplyKey: "ai:latest:text:0",
    })
  })

  it("oferece o botão somente quando a IA identifica necessidade e lead quente", async () => {
    const { env, statements, fetchMock } = setup(decision({ offerSalesperson: true }))
    await autoReply(env, "org", "conversation", "latest")
    expect(vi.mocked(sendText).mock.calls[0][4]).toEqual({
      talkButton: true,
      assignmentRevision: 0,
      aiReplyKey: "ai:latest:text:0",
    })
    expect(statements.some((sql) => sql.includes("UPDATE conversations SET human_requested_at"))).toBe(false)
    const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(request.text.format.schema.required).toContain("offerSalesperson")
    expect(request.text.format.schema.properties.lead.required).toContain("purchaseReadiness")
  })

  it.each([
    ["sem necessidade identificada", decision()],
    ["lead qualificado", decision({ offerSalesperson: true, lead: { ...decision().lead, status: "qualified", score: 80, purchaseReadiness: "considering" } })],
    ["nota abaixo de 70", decision({ offerSalesperson: true, lead: { ...decision().lead, score: 69 } })],
    ["nota ausente", decision({ offerSalesperson: true, lead: { ...decision().lead, score: null } })],
    ["nota inválida", decision({ offerSalesperson: true, lead: { ...decision().lead, score: 101 } })],
    ["pagamento impedido", decision({ offerSalesperson: true, lead: { ...decision().lead, paymentViability: "blocked" } })],
    ["viabilidade desconhecida", decision({ offerSalesperson: true, lead: { ...decision().lead, paymentViability: "unknown" } })],
  ])("não oferece o botão: %s", async (_label, result) => {
    const { env } = setup(result)
    await autoReply(env, "org", "conversation", "latest")
    expect(vi.mocked(sendText).mock.calls[0][4]).toEqual({
      talkButton: false,
      assignmentRevision: 0,
      aiReplyKey: "ai:latest:text:0",
    })
  })

  it("envia respostas longas em partes e limita a mensagem com botão", async () => {
    const { env } = setup(decision({ offerSalesperson: true, reply: "a".repeat(1500) }))
    await autoReply(env, "org", "conversation", "latest")
    const calls = vi.mocked(sendText).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls.every((call) => String(call[3]).length <= 1024)).toBe(true)
    expect(calls[0]?.[4]).toEqual({
      talkButton: false,
      assignmentRevision: 0,
      aiReplyKey: "ai:latest:text:0",
    })
    expect(calls[1]?.[4]).toEqual({
      talkButton: true,
      assignmentRevision: 0,
      aiReplyKey: "ai:latest:text:1",
    })
  })

  it("responde a formulários do WhatsApp recebidos como mensagens interativas", async () => {
    const { env } = setup(decision(), 1, {
      messageType: "interactive",
      messageBody:
        "O cliente concluiu um formulário no WhatsApp. Nome: Anderson. Interesse: moto elétrica.",
    })

    await autoReply(env, "org", "conversation", "latest")

    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toBe("Como posso ajudar?")
  })

  it("envia saudação e catálogo uma vez e pede reenvio por texto para erro 131060", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    const { env, fetchMock } = setup(decision(), 1, {
      messageType: "unsupported",
      messageErrorCode: "131060",
      messageBody: "[Conteúdo da mensagem não fornecido pela Meta.]",
      contentAvailable: 0,
      catalogStatus: "PENDENTE",
    })

    await autoReply(env, "org", "conversation", "latest")

    expect(fetchMock).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledTimes(2)
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain("Eu sou o Ana")
    expect(vi.mocked(sendText).mock.calls[1]?.[3]).toContain(
      "Pode me reenviar sua dúvida por texto?",
    )
    expect(sendCatalog).toHaveBeenCalledOnce()
  })

  it("responde à pergunta do cliente enquanto o catálogo está sendo enviado", async () => {
    const { env } = setup(
      decision({ reply: "A autonomia informada é de até 50 km." }),
      2,
      {
        messageBody: "Qual é a autonomia?",
        catalogStatus: "ENVIANDO",
        catalogJobStatus: "processing",
      },
    )

    await autoReply(env, "org", "conversation", "latest")

    expect(sendCatalog).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledOnce()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toBe(
      "A autonomia informada é de até 50 km.",
    )
  })

  it("não repete saudação nem catálogo em um novo erro 131060", async () => {
    const { env, fetchMock } = setup(decision(), 1, {
      messageType: "unsupported",
      messageErrorCode: "131060",
      messageBody: "[Conteúdo da mensagem não fornecido pela Meta.]",
      contentAvailable: 0,
      catalogStatus: "ENVIADO",
    })

    await autoReply(env, "org", "conversation", "latest")

    expect(fetchMock).not.toHaveBeenCalled()
    expect(sendCatalog).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledOnce()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain(
      "Pode me reenviar sua dúvida por texto?",
    )
  })

  it("não afirma que o catálogo foi enviado quando a Meta rejeita o envio", async () => {
    vi.mocked(catalogEnabled).mockResolvedValue(true)
    vi.mocked(sendCatalog).mockResolvedValue({
      enviadas: 0,
      erro: "A Meta recusou o envio.",
    })
    const { env } = setup(decision(), 1, {
      messageType: "unsupported",
      messageErrorCode: "131060",
      contentAvailable: 0,
      catalogStatus: "PENDENTE",
    })

    await autoReply(env, "org", "conversation", "latest")

    expect(vi.mocked(sendText).mock.calls[1]?.[3]).toContain(
      "Não consegui confirmar o envio completo do catálogo",
    )
  })

  it("envia uma resposta neutra se a IA retornar texto vazio", async () => {
    const { env } = setup(decision({ reply: "" }))

    await autoReply(env, "org", "conversation", "latest")

    expect(sendText).toHaveBeenCalledOnce()
    expect(vi.mocked(sendText).mock.calls[0]?.[3]).toContain(
      "Pode me contar um pouco mais",
    )
    expect(vi.mocked(sendText).mock.calls[0]?.[4]).toMatchObject({
      aiReplyKey: "ai:latest:fallback:0",
    })
  })

  it("não separa um emoji entre duas mensagens", async () => {
    const reply = `${"a".repeat(1023)}😀${"b".repeat(8)}`
    const { env } = setup(decision({ offerSalesperson: true, reply }))
    await autoReply(env, "org", "conversation", "latest")
    const parts = vi.mocked(sendText).mock.calls.map((call) => String(call[3]))
    expect(parts.join("")).toBe(reply)
    expect(parts.some((part) => part.includes("\ud83d") && !part.includes("😀"))).toBe(false)
  })

  it("preserva uma ficha longa em mensagens dentro do limite do WhatsApp", async () => {
    const reply = "Especificação verificada. ".repeat(350)
    const { env } = setup(decision({ reply }))
    await autoReply(env, "org", "conversation", "latest")
    const calls = vi.mocked(sendText).mock.calls
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.every((call) => String(call[3]).length <= 4000)).toBe(true)
    expect(calls.map((call) => call[3]).join(" ")).toContain("Especificação verificada.")
  })

  it("mantém o encaminhamento imediato quando a IA identifica necessidade de atendimento humano", async () => {
    const { env, statements } = setup(decision({ handoff: true, offerSalesperson: true }))
    await autoReply(env, "org", "conversation", "latest")
    expect(vi.mocked(sendText).mock.calls[0][4]).toEqual({
      talkButton: false,
      assignmentRevision: 0,
      aiReplyKey: "ai:latest:text:0",
    })

    expect(statements.some((sql) => sql.includes("UPDATE conversations SET human_requested_at"))).toBe(true)
  })

  it("preserva o horário da solicitação e não envia novamente o e-mail existente", async () => {
    const { env, statements } = setup(decision(), 2, { requestedAt: "2026-01-01 10:00:00" })
    await requestHuman(env, "org", "conversation", false)
    expect(statements.some((sql) => sql.includes("COALESCE(human_requested_at,CURRENT_TIMESTAMP)"))).toBe(true)
    expect(sendNotificationEmail).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
  })

  it("continua respondendo enquanto a conversa estiver atribuída mas não houver mensagem humana", async () => {
    const { env, fetchMock } = setup(decision(), 2, { assignedTo: "agent" })
    expect(await autoReply(env, "org", "conversation", "latest")).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(sendText).toHaveBeenCalledOnce()
  })

  it("não envia uma resposta que estava sendo preparada quando houve atribuição", async () => {
    const { env } = setup(decision(), 2, { takenOver: true })
    await autoReply(env, "org", "conversation", "latest")
    expect(sendText).not.toHaveBeenCalled()
  })
})
