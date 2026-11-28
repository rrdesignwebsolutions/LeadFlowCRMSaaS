import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../worker/index"
import { AIServiceError, previewWorkflowAI } from "../worker/ai"
import { catalogEnabled, runCatalogTool, sendCatalog, processPendingCatalogDeliveries } from "../worker/catalog"
import { sendText, sendFile } from "../worker/whatsapp"

vi.mock("../worker/catalog", () => ({
  catalogEnabled: vi.fn(async () => true),
  catalogTools: [
    { type: "function", name: "listarModelosCatalogo", description: "lista" },
    { type: "function", name: "consultarProduto", description: "consulta" },
    { type: "function", name: "obterFotosProduto", description: "fotos" },
    { type: "function", name: "compararProdutos", description: "compara" },
    { type: "function", name: "enviarFotoProduto", description: "envia" },
    { type: "function", name: "enviarCatalogoCompleto", description: "envia" },
  ],
  runCatalogTool: vi.fn(async () => ({ modelos: ["Modelo real"] })),
  sendCatalog: vi.fn(),
  processPendingCatalogDeliveries: vi.fn(),
}))
vi.mock("../worker/whatsapp", () => ({
  sendText: vi.fn(),
  sendFile: vi.fn(),
  fetchInboundMessageMedia: vi.fn(),
}))

function setup(options: { missingProfile?: boolean; key?: string; knowledge?: string } = {}) {
  const reads: Array<{ sql: string; args: unknown[] }> = []
  const run = vi.fn(() => { throw new Error("Escrita proibida") })
  const batch = vi.fn(() => { throw new Error("Batch proibido") })
  const env = {
    OPENAI_API_KEY: options.key === undefined ? "test-key" : options.key,
    OPENAI_MODEL: "configured-model",
    DB: {
      prepare(sql: string) {
        let args: unknown[] = []
        return {
          bind(...values: unknown[]) { args = values; return this },
          async first() {
            reads.push({ sql, args })
            if (options.missingProfile || args[0] !== "org-a") return null
            return {
              enabled: 0,
              assistant_name: "Ana",
              instructions: "Seja clara.",
              responseStyle: "conservative",
              businessDescription: "Loja A",
              language: "pt-BR",
              organization: "Organização A",
            }
          },
          async all() {
            reads.push({ sql, args })
            return { results: args[0] === "org-a" ? [{ name: "Base A", content: options.knowledge ?? "Conhecimento A" }] : [] }
          },
          run,
        }
      },
      batch,
    },
  } as unknown as Env
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  return { env, reads, run, batch, fetchMock }
}

function response(output: unknown[]) {
  return new Response(JSON.stringify({ output }), { status: 200 })
}
function message(text: string, handoff = false, offerFinancingSimulation = false) {
  return { type: "message", content: [{ type: "output_text", text: JSON.stringify({ reply: text, handoff, offerFinancingSimulation }) }] }
}
function call(name: string, id: string, args: object = {}) {
  return { type: "function_call", name, call_id: id, arguments: JSON.stringify(args) }
}
function request(fetchMock: ReturnType<typeof vi.fn>, index: number) {
  return JSON.parse(fetchMock.mock.calls[index]![1].body as string)
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("previewWorkflowAI", () => {
  it("codifica mensagens anteriores do assistente como output_text", async () => {
    const { env, fetchMock } = setup()
    fetchMock.mockResolvedValueOnce(response([message("Resposta da IA")]))
    await previewWorkflowAI(env, "org-a", [
      { role: "user", text: "Oi" },
      { role: "assistant", text: "Como posso ajudar?" },
      { role: "user", text: "Financiamento" },
    ])
    expect(request(fetchMock, 0).input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "Oi" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Como posso ajudar?" }] },
      { role: "user", content: [{ type: "input_text", text: "Financiamento" }] },
    ])
  })
  it.each([
    [401, "invalid_api_key", "authentication"],
    [429, "insufficient_quota", "quota"],
    [429, "rate_limit_exceeded", "rate_limit"],
    [404, "model_not_found", "model_unavailable"],
    [500, "server_error", "provider"],
  ])("classifica erro HTTP %i com código %s", async (status, providerCode, expected) => {
    const { env, fetchMock } = setup()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: providerCode } }), { status }))
    const error = await previewWorkflowAI(env, "org-a", [{ role: "user", text: "Oi" }]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AIServiceError)
    expect(error).toMatchObject({ code: expected })
  })

  it("preserva apenas diagnóstico seguro de HTTP, código e parâmetro", async () => {
    const { env, fetchMock } = setup()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: "unsupported_parameter", param: "tools[0].name", message: "detalhe sensível" },
    }), { status: 400 }))
    const error = await previewWorkflowAI(env, "org-a", [{ role: "user", text: "Oi" }]).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: "provider", status: 400, providerCode: "unsupported_parameter", parameter: "tools[0].name" })
    expect(String(error)).not.toContain("detalhe sensível")
  })
  it("usa perfil desativado, base isolada, modelo padrão e catálogo somente leitura", async () => {
    const { env, reads, run, batch, fetchMock } = setup()
    fetchMock
      .mockResolvedValueOnce(response([
        call("listarModelosCatalogo", "1"),
        call("consultarProduto", "2", { busca: "Modelo real" }),
        call("obterFotosProduto", "3", { busca: "Modelo real" }),
        call("compararProdutos", "4", { modelos: ["A", "B"] }),
      ]))
      .mockResolvedValueOnce(response([message("Resposta real da IA")]))

    expect(await previewWorkflowAI(env, "org-a", [{ role: "user", text: "Quais modelos?" }]))
      .toEqual({ reply: "Resposta real da IA", handoff: false, offerFinancingSimulation: false })
    expect(reads).toHaveLength(2)
    expect(reads.every((read) => read.args[0] === "org-a" && /organization_id=\?/.test(read.sql))).toBe(true)
    expect(catalogEnabled).toHaveBeenCalledWith(env, "org-a")
    expect(vi.mocked(runCatalogTool).mock.calls.map((args) => [args[1], args[3]])).toEqual([
      ["org-a", "listarModelosCatalogo"], ["org-a", "consultarProduto"],
      ["org-a", "obterFotosProduto"], ["org-a", "compararProdutos"],
    ])
    const first = request(fetchMock, 0)
    expect(first.model).toBe("configured-model")
    expect(first.store).toBe(false)
    expect(first.instructions).toContain("Organização A")
    expect(first.instructions).toContain("Conhecimento A")
    expect(first.instructions).toContain("Seja clara.")
    expect(first.instructions).toContain("MODO DE TESTE")
    expect(request(fetchMock, 1).input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call_output", call_id: "1", output: JSON.stringify({ modelos: ["Modelo real"] }) }),
    ]))
    expect(run).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
  })

  it("intercepta envios e rejeita ferramentas desconhecidas sem efeitos comerciais", async () => {
    const { env, run, batch, fetchMock } = setup()
    fetchMock
      .mockResolvedValueOnce(response([
        call("enviarFotoProduto", "1", { busca: "X", quantidade: 10 }),
        call("enviarCatalogoCompleto", "2"),
        call("ferramentaDesconhecida", "3"),
      ]))
      .mockResolvedValueOnce(response([message("Posso mostrar as opções.")]))
    const result = await previewWorkflowAI(env, "org-a", [{ role: "user", text: "Envie fotos e catálogo" }])
    expect(result.reply).toContain("Simulação: nenhum catálogo ou foto foi enviado")
    const outputs = request(fetchMock, 1).input.filter((item: { type: string }) => item.type === "function_call_output")
    expect(JSON.parse(outputs[0].output)).toMatchObject({ simulado: true, enviadas: 0 })
    expect(JSON.parse(outputs[1].output)).toMatchObject({ simulado: true, enviadas: 0 })
    expect(JSON.parse(outputs[2].output)).toHaveProperty("erro")
    expect(runCatalogTool).not.toHaveBeenCalled()
    expect(sendCatalog).not.toHaveBeenCalled()
    expect(processPendingCatalogDeliveries).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
    expect(sendFile).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
  })

  it("limita histórico, mensagens, base e resposta", async () => {
    const { env, fetchMock } = setup({ knowledge: "k".repeat(160000) })
    fetchMock.mockResolvedValueOnce(response([message("r".repeat(5000))]))
    const history = Array.from({ length: 25 }, (_, i) => ({
      role: "user" as const, text: `${i}:` + "x".repeat(5000),
    }))
    expect((await previewWorkflowAI(env, "org-a", history)).reply.length).toBe(4000)
    const input = request(fetchMock, 0).input
    expect(input).toHaveLength(20)
    expect(input[0].content[0].text).toHaveLength(4000)
    expect(input[0].content[0].text.startsWith("5:")).toBe(true)
    expect(request(fetchMock, 0).instructions.split("BASE DE CONHECIMENTO\n")[1].split("\n\nMODO DE TESTE")[0]).toHaveLength(150000)
  })

  it("não disponibiliza catálogo quando está indisponível e propaga erros do modelo", async () => {
    vi.mocked(catalogEnabled).mockResolvedValueOnce(false)
    const { env, fetchMock } = setup()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(previewWorkflowAI(env, "org-a", [{ role: "user", text: "Oi" }])).rejects.toThrow("OpenAI respondeu 503")
    expect(request(fetchMock, 0).tools).toBeUndefined()
    expect(runCatalogTool).not.toHaveBeenCalled()
  })

  it("informa falhas de configuração e de resposta sem chamar serviços desnecessariamente", async () => {
    const noKey = setup({ key: "" })
    await expect(previewWorkflowAI(noKey.env, "org-a", [{ role: "user", text: "Oi" }])).rejects.toThrow("OPENAI_API_KEY")
    expect(noKey.reads).toHaveLength(0)
    const noProfile = setup({ missingProfile: true })
    await expect(previewWorkflowAI(noProfile.env, "org-b", [{ role: "user", text: "Oi" }])).rejects.toThrow("Perfil de IA")
    expect(noProfile.fetchMock).not.toHaveBeenCalled()
    const empty = setup()
    await expect(previewWorkflowAI(empty.env, "org-a", [])).rejects.toThrow("Histórico")
    empty.fetchMock.mockResolvedValueOnce(response([]))
    await expect(previewWorkflowAI(empty.env, "org-a", [{ role: "user", text: "Oi" }])).rejects.toThrow("não retornou")
  })

  it("retorna o encaminhamento separado da resposta e rejeita formato inválido sem efeitos", async () => {
    const { env, run, batch, fetchMock } = setup()
    fetchMock.mockResolvedValueOnce(response([message("Vou confirmar com a equipe.", true)]))
    expect(await previewWorkflowAI(env, "org-a", [{ role: "user", text: "É compatível?" }]))
      .toEqual({ reply: "Vou confirmar com a equipe.", handoff: true, offerFinancingSimulation: false })
    expect(request(fetchMock, 0).text.format.schema.required).toEqual(["reply", "handoff", "offerFinancingSimulation"])
    expect(run).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(response([{ type: "message", content: [{ type: "output_text", text: "não é JSON" }] }]))
    await expect(previewWorkflowAI(env, "org-a", [{ role: "user", text: "Oi" }])).rejects.toThrow("formato esperado")
  })

  it("mostra a opção de simulação apenas quando disponível, sem registrar pedido", async () => {
    const { env, run, batch, fetchMock } = setup()
    fetchMock.mockResolvedValueOnce(response([message("Clique para pedir a simulação.", false, true)]))
    expect(await previewWorkflowAI(env, "org-a", [{ role: "user", text: "Quero simular financiamento" }], true))
      .toMatchObject({ offerFinancingSimulation: true })
    expect(run).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
  })
})
