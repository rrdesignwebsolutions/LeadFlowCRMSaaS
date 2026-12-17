import { describe, expect, it } from "vitest"
import { clipboardImage } from "../src/inboxClipboard"

const item = (type: string, file: File | null, kind = "file") => ({
  kind,
  type,
  getAsFile: () => file,
})

describe("imagem colada na caixa de entrada", () => {
  it("prepara uma imagem PNG sem nome para anexar", () => {
    const pasted = new File(["pixels"], "", { type: "image/png" })
    const result = clipboardImage([item("image/png", pasted)])

    expect(result).toMatchObject({
      file: { name: "imagem-colada.png", type: "image/png", size: 6 },
    })
  })

  it("ignora texto e rejeita imagens não suportadas ou acima do limite", () => {
    expect(clipboardImage([item("text/plain", null, "string")])).toBeNull()
    expect(clipboardImage([item("image/webp", new File(["x"], "print.webp", { type: "image/webp" }))]))
      .toEqual({ error: "Cole uma imagem PNG ou JPEG." })
    expect(clipboardImage([item("image/png", new File([new Uint8Array(5 * 1024 * 1024 + 1)], "print.png", { type: "image/png" }))]))
      .toEqual({ error: "A imagem deve ter no máximo 5 MB." })
  })
})
