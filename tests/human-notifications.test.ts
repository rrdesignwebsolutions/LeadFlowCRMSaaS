import { describe, expect, it } from "vitest"
import { newHumanRequests, type HumanRequest } from "../src/humanNotifications"

const request = (id: string, humanRequestedAt: string): HumanRequest => ({
  id, humanRequestedAt, name: null, phone: "123",
})

describe("notificações de atendimento humano", () => {
  it("não repete avisos pendentes e detecta novas solicitações e reaberturas", () => {
    const first = request("a", "1")
    const initial = newHumanRequests(null, [first])
    expect(initial.arrivals).toEqual([])
    const next = newHumanRequests(initial.next, [first, request("b", "2")])
    expect(next.arrivals.map((item) => item.id)).toEqual(["b"])
    const cleared = newHumanRequests(next.next, [request("b", "2")])
    expect(cleared.arrivals).toEqual([])
    const reopened = newHumanRequests(cleared.next, [request("a", "3"), request("b", "2")])
    expect(reopened.arrivals.map((item) => item.id)).toEqual(["a"])
  })
})
