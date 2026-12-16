import { describe, expect, it } from "vitest"
import { leadCategory, scoreCategory, sortLeads } from "../src/Leads"

describe("colunas de leads por nota da IA", () => {
  it.each([
    [null, "unscored"],
    [0, "cold"],
    [39, "cold"],
    [40, "warm"],
    [69, "warm"],
    [70, "hot"],
    [100, "hot"],
  ] as const)("classifica a nota %s como %s", (score, category) => {
    expect(scoreCategory(score)).toBe(category)
  })

  it("coloca o status Quente na coluna Quentes sem alterar a nota da IA", () => {
    expect(leadCategory({ status: "hot", aiScore: 50 })).toBe("hot")
    expect(leadCategory({ status: "hot", aiScore: null })).toBe("hot")
    expect(leadCategory({ status: "cold", aiScore: 85 })).toBe("cold")
    expect(leadCategory({ status: "qualified", aiScore: 50 })).toBe("warm")
    expect(leadCategory({ status: "qualified", aiScore: 70 })).toBe("hot")
  })

  describe("ordenação dos leads", () => {
    const leads = [
      { id: "older-high", status: "new", aiScore: 65, createdAt: "2026-01-01 10:00:00" },
      { id: "newer-low", status: "hot", aiScore: 45, createdAt: "2026-01-02 14:00:00" },
      { id: "newer-high", status: "new", aiScore: 65, createdAt: "2026-01-02 10:00:00" },
      { id: "unscored", status: "new", aiScore: null, createdAt: "2026-01-03 10:00:00" },
    ]
    const ids = (ordered: typeof leads) => ordered.map((lead) => lead.id)

    it("ordena as notas nos dois sentidos e deixa os leads sem nota no final", () => {
      expect(ids(sortLeads(leads, ["score-desc"]))).toEqual(["older-high", "newer-high", "newer-low", "unscored"])
      expect(ids(sortLeads(leads, ["score-asc"]))).toEqual(["newer-low", "older-high", "newer-high", "unscored"])
    })

    it("agrupa por dia e ordena pela nota em cada dia, independentemente da ordem escolhida", () => {
      expect(ids(sortLeads(leads, ["newest", "score-desc"]))).toEqual(["unscored", "newer-high", "newer-low", "older-high"])
      expect(ids(sortLeads(leads, ["score-desc", "newest"]))).toEqual(["unscored", "newer-high", "newer-low", "older-high"])
      expect(ids(sortLeads(leads, ["oldest", "score-asc"]))).toEqual(["older-high", "newer-low", "newer-high", "unscored"])
      expect(ids(sortLeads(leads, ["newest"]))).toEqual(["unscored", "newer-low", "newer-high", "older-high"])
    })

    it("agrupa pelo dia em Brasília e usa o horário para desempatar notas iguais", () => {
      const boundary = [
        { id: "prior", status: "new", aiScore: 60, createdAt: "2026-01-02T02:59:00Z" },
        { id: "first", status: "new", aiScore: 60, createdAt: "2026-01-02T03:00:00Z" },
        { id: "last", status: "new", aiScore: 60, createdAt: "2026-01-02T23:00:00Z" },
        { id: "no-date", status: "new", aiScore: 99, createdAt: "invalid" },
      ]
      expect(ids(sortLeads(boundary, ["score-desc", "newest"]))).toEqual(["last", "first", "prior", "no-date"])
    })

    it("mantém a ordem original por status e nota quando não há seleção", () => {
      expect(ids(sortLeads(leads, []))).toEqual(["newer-low", "older-high", "newer-high", "unscored"])
      expect(leads[0].id).toBe("older-high")
    })
  })
})
