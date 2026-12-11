import { afterEach, describe, expect, it, vi } from "vitest"
import { AsaasRequestError, createAsaasCheckout, getAsaasPayment } from "../worker/asaas"

const env = { ASAAS_ENVIRONMENT: "sandbox", ASAAS_API_KEY: "test-key" }
const input = {
  reference: "order-1",
  plan: "pro",
  cycle: "annual" as const,
  firstDueDate: "2027-01-15",
  returnUrl: "https://example.test/vendas?order_nsu=order-1",
}

afterEach(() => vi.unstubAllGlobals())

describe("Asaas API", () => {
  it("creates a recurring checkout with the selected annual price and first due date", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      id: "checkout-1",
      link: "https://sandbox.asaas.com/checkoutSession/show/checkout-1",
    }))
    vi.stubGlobal("fetch", fetchMock)

    await expect(createAsaasCheckout(env, input)).resolves.toEqual({
      id: "checkout-1",
      url: "https://sandbox.asaas.com/checkoutSession/show/checkout-1",
    })
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toBe("https://api-sandbox.asaas.com/v3/checkouts")
    expect(options.headers.access_token).toBe("test-key")
    expect(JSON.parse(options.body)).toMatchObject({
      chargeTypes: ["RECURRENT"],
      billingTypes: ["CREDIT_CARD"],
      externalReference: "order-1",
      items: [{ value: 2190, quantity: 1 }],
      subscription: { cycle: "YEARLY", nextDueDate: "2027-01-15" },
    })
  })

  it("marks an ambiguous checkout failure as uncertain to prevent unsafe retries", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")))
    await expect(createAsaasCheckout(env, input)).rejects.toMatchObject({
      status: null,
      outcomeUncertain: true,
    })
  })

  it("treats a malformed or untrusted checkout link as an uncertain result", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "checkout-1",
      link: "https://attacker.example/checkout",
    })))
    await expect(createAsaasCheckout(env, input)).rejects.toMatchObject({
      outcomeUncertain: true,
    })
  })

  it("does not send invalid input or use an unconfigured environment", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    await expect(createAsaasCheckout(env, { ...input, firstDueDate: "2027-02-30" })).rejects.toThrow()
    await expect(createAsaasCheckout({ ...env, ASAAS_ENVIRONMENT: "other" }, input)).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("exposes provider failures without leaking the response body", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("private response", { status: 401 })))
    await expect(getAsaasPayment(env, "pay_123")).rejects.toEqual(new AsaasRequestError(401, false))
  })
})
