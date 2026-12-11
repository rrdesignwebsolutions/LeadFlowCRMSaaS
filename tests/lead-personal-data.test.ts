import { describe, expect, it } from "vitest"
import { redactLeadPersonalData } from "../worker/ai"

describe("redação de dados pessoais para classificação", () => {
  it("removes submitted identity, contact, and financial details", () => {
    const text = [
      "Nome completo: Ana Maria Silva",
      "CPF: 123.456.789-09",
      "Celular com DDD: (35) 99886-0633",
      "E-mail: ana@example.com",
      "CEP: 37502-028",
      "Data de nascimento: 12/03/1990",
      "Renda: R$ 4.500,00",
      "Meu nome é Carlos Souza.",
    ].join("\n")

    const redacted = redactLeadPersonalData(text)
    for (const privateValue of [
      "Ana Maria Silva",
      "123.456.789-09",
      "99886-0633",
      "ana@example.com",
      "37502-028",
      "12/03/1990",
      "4.500,00",
      "Carlos Souza",
    ])
      expect(redacted).not.toContain(privateValue)
    expect(redacted).toContain("CPF: [dado pessoal redigido]")
  })
})
