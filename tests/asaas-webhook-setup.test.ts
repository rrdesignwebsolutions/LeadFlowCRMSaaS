import { afterEach, describe, expect, it, vi } from "vitest"
import { ensureAsaasWebhook } from "../worker/asaas-webhook-setup"
import type { Env } from "../worker/index"

const webhookToken = "sandbox-webhook-token-value-32-chars"

function setup(overrides: Partial<Env> = {}) {
  return {
    APP_ORIGIN: "https://sandbox.example.test",
    ASAAS_ENVIRONMENT: "sandbox",
    ASAAS_ACCOUNT_CHECKOUT_ENABLED: "true",
    ASAAS_API_KEY: "sandbox-api-key",
    ASAAS_WEBHOOK_TOKEN: webhookToken,
    SUPPORT_EMAIL: "billing@example.test",
    ...overrides,
  } as Env
}

afterEach(() => vi.unstubAllGlobals())

describe("configuração idempotente do webhook Asaas Sandbox", () => {
  it("cria apenas o webhook isolado e usa o token secreto sem devolvê-lo", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({
        id: "webhook-1",
        url: "https://sandbox.example.test/api/billing/webhook/asaas",
        enabled: true,
      }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(ensureAsaasWebhook(setup())).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const create = fetchMock.mock.calls[1]![1] as RequestInit
    const body = JSON.parse(String(create.body))
    expect(body).toMatchObject({
      enabled: true,
      interrupted: false,
      sendType: "SEQUENTIALLY",
      url: "https://sandbox.example.test/api/billing/webhook/asaas",
      authToken: webhookToken,
      events: expect.arrayContaining([
        "CHECKOUT_PAID",
        "SUBSCRIPTION_CREATED",
        "SUBSCRIPTION_DELETED",
        "PAYMENT_CONFIRMED",
        "PAYMENT_REFUNDED",
      ]),
    })
  })

  it("reconcilia o webhook já existente em vez de duplicá-lo", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{
        id: "webhook-existing",
        url: "https://sandbox.example.test/api/billing/webhook/asaas",
      }] }))
      .mockResolvedValueOnce(Response.json({
        id: "webhook-existing",
        url: "https://sandbox.example.test/api/billing/webhook/asaas",
        enabled: true,
      }))
    vi.stubGlobal("fetch", fetchMock)
    await ensureAsaasWebhook(setup())
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/webhooks/webhook-existing")
    expect((fetchMock.mock.calls[1]![1] as RequestInit).method).toBe("PUT")
  })

  it("configura produção e recusa token fraco ou mais de um webhook conflitante", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({
        id: "production-hook",
        url: "https://sandbox.example.test/api/billing/webhook/asaas",
        enabled: true,
      }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(ensureAsaasWebhook(setup({
      ASAAS_ENVIRONMENT: "production",
      APP_ORIGIN: "https://sandbox.example.test",
    }))).resolves.toBeUndefined()
    await expect(ensureAsaasWebhook(setup({ ASAAS_WEBHOOK_TOKEN: "short" }))).rejects.toThrow()
    fetchMock.mockResolvedValue(Response.json({ data: [
      { id: "one", url: "https://sandbox.example.test/api/billing/webhook/asaas" },
      { id: "two", url: "https://sandbox.example.test/api/billing/webhook/asaas" },
    ] }))
    await expect(ensureAsaasWebhook(setup())).rejects.toThrow("mais de um")
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
