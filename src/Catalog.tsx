import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Boxes, ChevronLeft, ChevronRight, Pencil, Trash2, Upload } from "lucide-react";
import { api, errorMessage } from "./api";
import { formatCentsInput, formatExistingCurrency } from "./currency";

type Spec = { label: string; value: string };
type CardInterestType = "no_interest" | "machine_fee";
type Product = {
  id: string; name: string; model: string; version: string | null; brand: string | null; category: string | null;
  description: string | null; specs: Spec[]; priceText: string | null; salePriceText: string | null; cardInstallments: string | null; cardInstallmentText: string | null; cardTotalText: string | null; cardInterestType: CardInterestType | null; status: "draft" | "approved" | "rejected";
  authorized: boolean; availability: "unknown" | "in_stock" | "out_of_stock"; availabilityAt: string | null;
  stockConfirmed: boolean; images: Array<{ id: string; isPrimary: boolean }>;
  video: { id: string } | null;
};

const statusText = { draft: "Rascunho", approved: "Aprovado", rejected: "Rejeitado" };
const specsToText = (specs: Spec[]) => specs.map((s) => `${s.label}: ${s.value}`).join("\n");
const textToSpecs = (text: string): Spec[] =>
  text.split("\n").map((line) => {
    const i = line.indexOf(":");
    return i > 0 ? { label: line.slice(0, i).trim(), value: line.slice(i + 1).trim() } : { label: "", value: "" };
  }).filter((s) => s.label && s.value);

function CurrencyInput({ name, value, placeholder }: { name: string; value?: string | null; placeholder: string }) {
  const initial = formatExistingCurrency(value);
  const [legacy, setLegacy] = useState(initial === null);

  function change(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    if (legacy && input.value && !/^[\d\s.,$Rr]*$/.test(input.value)) {
      input.setCustomValidity("Apague o valor anterior e digite apenas números.");
      return;
    }
    input.setCustomValidity("");
    setLegacy(false);
    const digitsAfterCursor = input.value.slice(input.selectionStart ?? input.value.length).replace(/\D/g, "").length;
    input.value = formatCentsInput(input.value);
    let cursor = input.value.length;
    let remaining = digitsAfterCursor;
    while (cursor > 0 && remaining > 0) {
      cursor--;
      if (/\d/.test(input.value[cursor])) remaining--;
    }
    input.setSelectionRange(cursor, cursor);
  }

  return <>
    <input name={name} type="text" inputMode="numeric" autoComplete="off" defaultValue={initial ?? value ?? ""} placeholder={placeholder} onChange={change}
      onKeyDown={(event) => {
        const input = event.currentTarget;
        if (event.key === "Backspace" && input.selectionStart === input.value.length &&
          input.selectionEnd === input.value.length && /^R\$ 0,00$/.test(input.value)) {
          event.preventDefault();
          input.value = "";
          input.setCustomValidity("");
          setLegacy(false);
        }
      }}
      onPaste={(event) => {
        const pasted = event.clipboardData.getData("text").trim();
        if (!/[.,]/.test(pasted)) return;
        const formatted = formatExistingCurrency(pasted);
        if (formatted === null) return;
        event.preventDefault();
        event.currentTarget.value = formatted;
        event.currentTarget.setCustomValidity("");
        setLegacy(false);
      }} />
    {legacy && <small className="muted">Valor anterior mantido. Para alterar, apague e digite somente números.</small>}
  </>;
}

function ProductForm({ product, busy, onSubmit, onCancel }: {
  product?: Product; busy: boolean; onSubmit: (body: Record<string, unknown>, files: File[]) => void; onCancel?: () => void;
}) {
  const [cardInterestType, setCardInterestType] = useState<CardInterestType | null>(product?.cardInterestType ?? null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const f = new FormData(form);
    const files = f.getAll("photos").filter((x): x is File => x instanceof File && x.size > 0);
    onSubmit({
      name: f.get("name"), model: f.get("model"), version: f.get("version"), brand: f.get("brand"),
      category: f.get("category"), priceText: f.get("priceText"), salePriceText: f.get("salePriceText"),
      cardInstallments: f.get("cardInstallments"), cardInstallmentText: f.get("cardInstallmentText"), cardTotalText: f.get("cardTotalText"), cardInterestType, description: f.get("description"),
      specs: textToSpecs(String(f.get("specs") ?? "")),
    }, files);
    if (!product) { form.reset(); setCardInterestType(null); }
  }

  return (
    <form className="form" onSubmit={submit}>
      <label>Nome<input name="name" required maxLength={120} defaultValue={product?.name} /></label>
      <label>Modelo<input name="model" required maxLength={80} defaultValue={product?.model} placeholder="Ex.: TERA" /></label>
      <label>Versão<input name="version" maxLength={80} defaultValue={product?.version ?? ""} /></label>
      <label>Marca<input name="brand" maxLength={80} defaultValue={product?.brand ?? ""} /></label>
      <label>Categoria<input name="category" maxLength={80} defaultValue={product?.category ?? ""} /></label>
      <label>Preço normal à vista no Pix ou dinheiro (opcional)<CurrencyInput name="priceText" value={product?.priceText} placeholder="R$ 0,00" /></label>
      <label>Nº de parcelas no cartão (opcional)<input name="cardInstallments" inputMode="numeric" maxLength={10} defaultValue={product?.cardInstallments ?? ""} placeholder="Ex.: 12" /></label>
      <label>Valor da parcela no cartão (opcional, personalizável)<CurrencyInput name="cardInstallmentText" value={product?.cardInstallmentText} placeholder="R$ 0,00" /></label>
      <label>Valor total no cartão (opcional)<CurrencyInput name="cardTotalText" value={product?.cardTotalText} placeholder="R$ 0,00" /></label>
      <fieldset className="catalog-card-interest">
        <legend>Condição das parcelas no cartão (opcional)</legend>
        <label><input type="checkbox" checked={cardInterestType === "no_interest"} onChange={(e) => setCardInterestType(e.target.checked ? "no_interest" : null)} /> Sem juros</label>
        <label><input type="checkbox" checked={cardInterestType === "machine_fee"} onChange={(e) => setCardInterestType(e.target.checked ? "machine_fee" : null)} /> Com pequena taxa de juros da máquina</label>
      </fieldset>
      <p className="muted">Financiamos em até 36x pela Sicredi, com ou sem entrada, somente para pessoas com nome limpo, sem restrições.</p>
      <label>Preço de oferta à vista no Pix ou dinheiro (opcional, preencha quando houver promoção)<CurrencyInput name="salePriceText" value={product?.salePriceText} placeholder="R$ 0,00" /></label>
      <label>Descrição<textarea name="description" rows={3} maxLength={2000} defaultValue={product?.description ?? ""} /></label>
      <label>Especificações (uma por linha, no formato "Item: valor")
        <textarea name="specs" rows={6} defaultValue={specsToText(product?.specs ?? [])} placeholder={"Motor: 800W\nAutonomia: 60 km\nBateria: Chumbo-ácido 60V"} />
      </label>
      {!product && (
        <label>Fotos da moto (JPG ou PNG, até 5 MB cada, a primeira será a principal)
          <input type="file" name="photos" accept="image/jpeg,image/png" multiple />
        </label>
      )}
      <div className="catalog-actions">
        <button className="button" disabled={busy}>{product ? "Salvar" : "Cadastrar produto"}</button>
        {onCancel && <button type="button" className="button secondary" onClick={onCancel}>Cancelar</button>}
      </div>
    </form>
  );
}

function VideoUpload({ disabled, uploading, onSelect }: {
  disabled: boolean; uploading: boolean; onSelect: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);

  return <>
    <input ref={input} type="file" accept="video/*,.mp4,.mov" hidden disabled={disabled}
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) onSelect(file);
      }} />
    <button type="button" className="button secondary" disabled={disabled} onClick={() => input.current?.click()}>
      <Upload size={14} /> {uploading ? "Preparando vídeo..." : "Adicionar vídeo"}
    </button>
  </>;
}

export default function Catalog() {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [storageReady, setStorageReady] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [videoStatus, setVideoStatus] = useState<{ productId: string; message: string; error: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<{ products: Product[]; canEdit: boolean; storageReady: boolean }>("/api/catalog/products");
      setProducts(data.products); setCanEdit(data.canEdit); setStorageReady(data.storageReady);
    } catch (e) { setError(errorMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); await load(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }

  const update = (id: string, body: Record<string, unknown>) =>
    run(() => api(`/api/catalog/products/${id}`, { method: "PUT", body }));

  const moveImage = (p: Product, from: number, to: number) => {
    if (from === to || to < 0 || to >= p.images.length) return;
    const ids = p.images.map((i) => i.id);
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    void run(() => api(`/api/catalog/products/${p.id}/images/order`, { method: "PUT", body: { ids } }));
  };

  const sendImage = async (id: string, file: File) => {
    const body = new FormData();
    body.set("file", file);
    const response = await fetch(`/api/catalog/products/${id}/images`, { method: "POST", body, credentials: "same-origin" });
    const data = await response.json().catch(() => ({})) as { error?: string };
    if (!response.ok) throw new Error(data.error ?? `Falha ao enviar a foto ${file.name}.`);
  };

  async function create(body: Record<string, unknown>, files: File[]) {
    await run(async () => {
      const { id } = await api<{ id: string }>("/api/catalog/products", { method: "POST", body });
      for (const file of files.slice(0, 10)) await sendImage(id, file);
    });
  }

  async function upload(id: string, event: ChangeEvent<HTMLInputElement>, room: number) {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []).slice(0, room);
    if (!files.length) return;
    await run(async () => {
      for (const file of files) await sendImage(id, file);
    });
    input.value = "";
  }

  async function uploadVideo(id: string, file: File) {
    setVideoStatus(null);
    if (!file.size) {
      setVideoStatus({ productId: id, message: "Não foi possível ler o vídeo. Selecione o arquivo novamente.", error: true });
      return;
    }
    setBusy(true);
    setError("");
    setVideoStatus({ productId: id, message: "Preparando vídeo no aparelho. Mantenha esta tela aberta...", error: false });
    try {
      const { prepareCatalogVideo } = await import("./catalogVideo");
      let previousProgress = -1;
      const prepared = await prepareCatalogVideo(file, (progress) => {
        if (progress === previousProgress) return;
        previousProgress = progress;
        setVideoStatus({ productId: id, message: `Convertendo vídeo: ${progress}%. Mantenha esta tela aberta.`, error: false });
      });
      setVideoStatus({ productId: id, message: "Enviando vídeo, aguarde...", error: false });
      const body = new FormData();
      body.set("file", prepared);
      const response = await fetch(`/api/catalog/products/${id}/video`, { method: "POST", body, credentials: "same-origin" });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Falha ao enviar o vídeo.");
      setVideoStatus({ productId: id, message: "Vídeo enviado com sucesso.", error: false });
      await load();
    } catch (e) {
      setVideoStatus({ productId: id, message: errorMessage(e), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (!products) return error ? <p className="auth-error" role="alert">{error}</p> : null;

  return (
    <>
      <div className="page-heading"><div><h1>Catálogo</h1><p>A IA só envia mídias e informações de produtos aprovados e autorizados para venda.</p></div></div>
      {!storageReady && <p className="auth-error" role="alert">O armazenamento de fotos e vídeos (R2) ainda não está configurado neste ambiente.</p>}
      {error && <p className="auth-error" role="alert">{error}</p>}

      {canEdit && (
        <section className="panel spaced">
          <div className="panel-title"><div><h2><Boxes size={18} /> Novo produto</h2><p>Novos produtos já ficam aprovados e autorizados; desative aqui se não quiser que a IA ofereça.</p></div></div>
          <ProductForm busy={busy} onSubmit={(body, files) => void create(body, files)} />
        </section>
      )}

      {products.length === 0 && <p className="muted">Nenhum produto cadastrado.</p>}

      {products.map((p) => (
        <section className="panel spaced catalog-card" key={p.id}>
          <div className="panel-title">
            <div>
              <h2>{p.name} <small>{p.model}{p.version ? ` · ${p.version}` : ""}</small></h2>
              <p>{[p.brand, p.category, p.salePriceText ? `${p.priceText ?? ""} → ${p.salePriceText}` : p.priceText].filter(Boolean).join(" · ") || "Sem detalhes comerciais"}</p>
            </div>
            <div className="catalog-tags">
              <span className={p.status === "approved" ? "tag" : "tag warning"}>{statusText[p.status]}</span>
              <span className={p.authorized ? "tag" : "tag warning"}>{p.authorized ? "Autorizado" : "Não autorizado"}</span>
              <span className={p.stockConfirmed ? "tag" : "tag warning"}>{p.stockConfirmed ? "Em estoque" : "Estoque não confirmado"}</span>
            </div>
          </div>

          <div className="catalog-gallery">
            {p.images.map((image, index) => (
              <figure
                key={image.id}
                className={image.isPrimary ? "primary" : ""}
                draggable={canEdit}
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", image.id); }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const from = p.images.findIndex((i) => i.id === e.dataTransfer.getData("text/plain"));
                  if (from >= 0) moveImage(p, from, index);
                }}
              >
                <img src={`/api/catalog/images/${image.id}`} alt={`${p.name}`} loading="lazy" draggable={false} />
                {canEdit && (
                  <figcaption>
                    <button className="icon-button" title="Mover para a esquerda" aria-label="Mover para a esquerda" disabled={busy || index === 0} onClick={() => moveImage(p, index, index - 1)}><ChevronLeft size={14} /></button>
                    <button className="icon-button" title="Mover para a direita" aria-label="Mover para a direita" disabled={busy || index === p.images.length - 1} onClick={() => moveImage(p, index, index + 1)}><ChevronRight size={14} /></button>
                    <button className="icon-button" title="Excluir foto" aria-label="Excluir foto" onClick={() => confirm("Excluir esta foto?") && void run(() => api(`/api/catalog/images/${image.id}`, { method: "DELETE" }))}><Trash2 size={14} /></button>
                  </figcaption>
                )}
              </figure>
            ))}
            {canEdit && storageReady && p.images.length < 10 && (
              <label className="catalog-add-photo"><Upload size={16} /> Fotos<input type="file" accept="image/jpeg,image/png" multiple hidden disabled={busy} onChange={(e) => void upload(p.id, e, 10 - p.images.length)} /></label>
            )}
          </div>

          <div className="catalog-video">
            <span>{p.video ? "Vídeo cadastrado" : "Sem vídeo cadastrado"}</span>
            {p.video && <video controls preload="metadata" src={`/api/catalog/videos/${p.video.id}`} aria-label={`Vídeo de ${p.name}`} />}
            {canEdit && storageReady && (p.video ? (
              <button type="button" className="button secondary" disabled={busy} onClick={() => confirm("Excluir o vídeo deste produto?") && void run(() => api(`/api/catalog/videos/${p.video!.id}`, { method: "DELETE" }))}><Trash2 size={14} /> Excluir vídeo</button>
            ) : (
              <VideoUpload disabled={busy} uploading={busy && videoStatus?.productId === p.id} onSelect={(file) => void uploadVideo(p.id, file)} />
            ))}
            {videoStatus?.productId === p.id && <p className={videoStatus.error ? "auth-error" : "muted"} role={videoStatus.error ? "alert" : "status"}>{videoStatus.message}</p>}
            <small className="muted">O vídeo é convertido no aparelho para até 16 MB. Mantenha esta tela aberta durante a preparação e o envio.</small>
          </div>

          {editing === p.id ? (
            <ProductForm product={p} busy={busy} onCancel={() => setEditing(null)} onSubmit={(body) => { void update(p.id, body); setEditing(null); }} />
          ) : (
            p.specs.length > 0 && <ul className="catalog-specs">{p.specs.map((s, i) => <li key={i}><b>{s.label}:</b> {s.value}</li>)}</ul>
          )}

          {canEdit && editing !== p.id && (
            <div className="catalog-actions">
              <label>Status
                <select value={p.status} onChange={(e) => void update(p.id, { status: e.target.value })}>
                  <option value="draft">Rascunho</option><option value="approved">Aprovado</option><option value="rejected">Rejeitado</option>
                </select>
              </label>
              <label>Estoque
                <select value={p.availability} onChange={(e) => void update(p.id, { availability: e.target.value })}>
                  <option value="unknown">Não confirmado</option><option value="in_stock">Em estoque</option><option value="out_of_stock">Sem estoque</option>
                </select>
              </label>
              <label><span><input type="checkbox" checked={p.authorized} onChange={(e) => void update(p.id, { authorized: e.target.checked })} /> Autorizado para venda</span></label>
              <button className="button secondary" onClick={() => setEditing(p.id)}><Pencil size={14} /> Editar</button>
              <button className="button secondary" onClick={() => confirm(`Excluir ${p.name}?`) && void run(() => api(`/api/catalog/products/${p.id}`, { method: "DELETE" }))}><Trash2 size={14} /> Excluir</button>
            </div>
          )}
          {p.availabilityAt && <p className="muted">Estoque atualizado em {new Date(p.availabilityAt.replace(" ", "T") + "Z").toLocaleString("pt-BR")}. A IA inclui este produto no catálogo mesmo sem estoque confirmado; só confirma disponibilidade quando o estoque foi atualizado nos últimos 7 dias.</p>}
        </section>
      ))}
    </>
  );
}
