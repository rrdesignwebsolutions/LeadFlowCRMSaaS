type ClipboardFileItem = Pick<DataTransferItem, "kind" | "type" | "getAsFile">

type ClipboardImageResult = { file: File } | { error: string }

const imageLimit = 5 * 1024 * 1024

export function clipboardImage(items: Iterable<ClipboardFileItem>): ClipboardImageResult | null {
  const item = Array.from(items).find(
    (candidate) => candidate.kind === "file" && candidate.type.toLowerCase().startsWith("image/"),
  )
  if (!item) return null

  const file = item.getAsFile()
  if (!file) return { error: "Não foi possível ler a imagem copiada. Tente copiá-la novamente." }

  const mime = (file.type || item.type).toLowerCase().split(";")[0]!
  if (mime !== "image/png" && mime !== "image/jpeg")
    return { error: "Cole uma imagem PNG ou JPEG." }
  if (file.size === 0) return { error: "A imagem copiada está vazia." }
  if (file.size > imageLimit) return { error: "A imagem deve ter no máximo 5 MB." }

  const extension = mime === "image/png" ? "png" : "jpg"
  return {
    file: file.name
      ? file
      : new File([file], `imagem-colada.${extension}`, { type: mime, lastModified: file.lastModified }),
  }
}
