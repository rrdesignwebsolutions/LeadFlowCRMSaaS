import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ArrowDownUp, CalendarClock, ChevronRight, CircleHelp, Flame, MessageCircle, Phone, Plus, Search, Snowflake, Sun, Upload, X } from "lucide-react";
import { api, editableStatuses, errorMessage, money, statusLabels, toLocalInput, type Lead, type Team } from "./api";
import type { Conversation } from "./Inbox";
import { originLabel, saleOrigins } from "./saleOrigins";

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="modal wide" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <button className="icon-button modal-close" aria-label="Fechar" onClick={onClose}><X size={20} /></button>
        <h2>{title}</h2>
        {children}
      </section>
    </div>
  );
}

function NewLead({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> | void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/api/leads", { method: "POST", body: Object.fromEntries(new FormData(event.currentTarget)) });
      await onSaved();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }
  return (
    <Modal title="Novo lead" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label>Nome<input name="name" required maxLength={120} autoFocus /></label>
        <label>Telefone / WhatsApp<input name="phone" required placeholder="(11) 91234-5678" inputMode="tel" /></label>
        <label>E-mail<input name="email" type="email" maxLength={160} /></label>
        <label>Interesse / produto<input name="productInterest" maxLength={160} /></label>
        <label>Origem do lead<select name="source" defaultValue="unknown">{saleOrigins.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label>Observações<textarea name="notes" rows={3} maxLength={2000} /></label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <div className="modal-actions"><button className="button" disabled={busy}>{busy ? "Salvando..." : "Criar lead"}</button></div>
      </form>
    </Modal>
  );
}

function LeadDetail({ lead, onClose, onSaved, onOpenConversation, openingConversation, conversationError }: { lead: Lead; onClose: () => void; onSaved: () => Promise<void> | void; onOpenConversation?: () => void; openingConversation: boolean; conversationError: string }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [selling, setSelling] = useState(false);
  const [members, setMembers] = useState<Team["members"] | null>(null);
  const saleKey = useRef("");
  const sold = lead.status === "sold";

  useEffect(() => {
    if (!selling) return;
    let active = true;
    api<Team>("/api/team").then((team) => { if (active) setMembers(team.members.filter((member) => member.status === "active")); })
      .catch((e) => { if (active) setError(errorMessage(e)); });
    return () => { active = false; };
  }, [selling]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await onSaved();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    void run(() => api(`/api/leads/${lead.id}`, {
      method: "PATCH",
      body: { ...f, followUpAt: f.followUpAt ? new Date(f.followUpAt).toISOString() : null },
    }));
  }

  function sell(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    void run(() => api(`/api/leads/${lead.id}/sale`, {
      method: "POST",
      body: { amount: Number(f.amount.replace(/\./g, "").replace(",", ".")), units: Number(f.units), soldAt: f.soldAt ? `${f.soldAt}T12:00:00.000Z` : undefined, source: f.source, sellerId: f.sellerId, model: f.model, repeatSale: sold, requestKey: saleKey.current },
    }));
  }

  return (
    <Modal title={lead.name ?? lead.phone} onClose={onClose}>
      <p className="muted">{lead.phone}{lead.email ? ` · ${lead.email}` : ""}</p>
      {!selling && onOpenConversation && <div className="lead-detail-conversation">
        <button type="button" className="button secondary" onClick={onOpenConversation} disabled={openingConversation}><MessageCircle size={16} /> {openingConversation ? "Buscando conversa..." : "Abrir conversa"}</button>
        {conversationError && <p className="auth-error" role="alert">{conversationError}</p>}
      </div>}
      {selling ? (
        <form className="form" onSubmit={sell}>
          <label>Valor da venda (R$)<input name="amount" required inputMode="decimal" placeholder="1500,00" autoFocus /></label>
          <label>Unidades vendidas<input name="units" type="number" min="1" max="1000000" step="1" required defaultValue="1" /></label>
          <label>Data da venda<input name="soldAt" type="date" max={new Date().toISOString().slice(0, 10)} defaultValue={new Date().toISOString().slice(0, 10)} /></label>
          <label>Origem desta venda<select name="source" defaultValue={sold ? "returning_customer" : lead.source ?? "unknown"}>{saleOrigins.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
          <label>Vendedor<select name="sellerId" required defaultValue=""><option value="">Selecione o vendedor</option>{members?.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
          <label>Modelo vendido<input name="model" defaultValue={lead.productInterest ?? ""} maxLength={160} placeholder="Ex.: T10" /></label>
          <small className="muted">Origem inicial do lead: {originLabel(lead.source)}. Apenas vendas de Meta Ads e Google Ads entram no tráfego pago.</small>
          {error && <p className="auth-error" role="alert">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="button secondary" onClick={() => setSelling(false)}>Voltar</button>
            <button className="button" disabled={busy || !members}>Confirmar venda</button>
          </div>
        </form>
      ) : (
        <form className="form" onSubmit={save}>
          {sold
            ? <p className="callout-text">Vendido{lead.saleCents != null ? ` · ${money(lead.saleCents)}` : ""}</p>
            : <label>Status<select name="status" defaultValue={lead.status}>{editableStatuses.map((s) => <option key={s} value={s}>{statusLabels[s]}</option>)}</select></label>}
          {sold ? <p className="muted">Origem inicial: {originLabel(lead.source)}</p> : <label>Origem inicial do lead<select name="source" defaultValue={lead.source ?? "unknown"}>{saleOrigins.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>{lead.sourceMethod === "automatic" && <small className="muted">Identificada pelo anúncio no primeiro contato.</small>}</label>}
          <label>Interesse / produto<input name="productInterest" defaultValue={lead.productInterest ?? ""} maxLength={160} /></label>
          <label>Próxima ação<input name="nextAction" defaultValue={lead.nextAction ?? ""} maxLength={300} /></label>
          <label>Follow-up em<input name="followUpAt" type="datetime-local" defaultValue={toLocalInput(lead.followUpAt)} /></label>
          <label>Motivo da perda (se perdido)<input name="lossReason" defaultValue={lead.lossReason ?? ""} maxLength={300} /></label>
          <label>Observações<textarea name="notes" rows={4} defaultValue={lead.notes ?? ""} maxLength={2000} /></label>
          {error && <p className="auth-error" role="alert">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="button secondary" onClick={() => { saleKey.current = crypto.randomUUID(); setSelling(true); }}>{sold ? "Registrar nova venda" : "Registrar venda"}</button>
            <button className="button" disabled={busy}>Salvar</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

export function scoreCategory(score: number | null): "hot" | "warm" | "cold" | "unscored" {
  if (score === null) return "unscored";
  return score >= 70 ? "hot" : score >= 40 ? "warm" : "cold";
}

export function leadCategory(lead: Pick<Lead, "status" | "aiScore">): ReturnType<typeof scoreCategory> {
  if (lead.status === "hot" || lead.status === "cold") return lead.status;
  return scoreCategory(lead.aiScore);
}

const scoreColumns = [
  { key: "hot", label: "Quentes", range: "Status Quente ou nota 70 a 100", icon: Flame },
  { key: "warm", label: "Mornos", range: "Nota 40 a 69", icon: Sun },
  { key: "cold", label: "Frios", range: "Nota abaixo de 40", icon: Snowflake },
  { key: "unscored", label: "Sem nota", range: "Aguardando avaliação", icon: CircleHelp },
] as const;

type SortOption = "score-desc" | "score-asc" | "newest" | "oldest";
const sortOptions: { value: SortOption; label: string; group: "score" | "date" }[] = [
  { value: "score-desc", label: "Nota maior para menor", group: "score" },
  { value: "score-asc", label: "Nota menor para maior", group: "score" },
  { value: "newest", label: "Mais recentes", group: "date" },
  { value: "oldest", label: "Mais antigos", group: "date" },
];
const priority: Record<string, number> = { hot: 0, negotiating: 1, qualified: 2, follow_up: 3, financial_pending: 4, in_service: 5, new: 6, not_contacted: 7, cold: 8, sold: 9, lost: 10 };

export function sortLeads<T extends Pick<Lead, "status" | "aiScore" | "createdAt">>(leads: T[], options: SortOption[]): T[] {
  const scoreSort = options.find((option) => option === "score-desc" || option === "score-asc");
  const dateSort = options.find((option) => option === "newest" || option === "oldest");
  const formatter = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });
  const dates = new Map<T, { timestamp: number; day: string } | null>();
  if (dateSort) for (const lead of leads) {
    const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(lead.createdAt)
      ? `${lead.createdAt.replace(" ", "T")}Z` : lead.createdAt;
    const timestamp = Date.parse(iso);
    dates.set(lead, Number.isNaN(timestamp) ? null : { timestamp, day: formatter.format(timestamp) });
  }
  const compareNullable = (left: number | null, right: number | null, descending: boolean) => {
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
    return descending ? right - left : left - right;
  };
  return [...leads].sort((a, b) => {
    if (!options.length) return (priority[a.status] ?? 9) - (priority[b.status] ?? 9) || (b.aiScore ?? -1) - (a.aiScore ?? -1);
    const leftDate = dates.get(a) ?? null;
    const rightDate = dates.get(b) ?? null;
    if (dateSort && scoreSort) {
      if (!leftDate || !rightDate) {
        if (leftDate !== rightDate) return leftDate ? -1 : 1;
      } else if (leftDate.day !== rightDate.day) {
        return dateSort === "newest" ? rightDate.day.localeCompare(leftDate.day) : leftDate.day.localeCompare(rightDate.day);
      }
    }
    if (scoreSort) {
      const byScore = compareNullable(a.aiScore, b.aiScore, scoreSort === "score-desc");
      if (byScore) return byScore;
    }
    return dateSort ? compareNullable(leftDate?.timestamp ?? null, rightDate?.timestamp ?? null, dateSort === "newest") : 0;
  });
}

function readLeadSort(organizationId: string): SortOption[] {
  try {
    const saved = window.localStorage.getItem(`avflow-leads-sort:${organizationId}`);
    if (!saved) return [];
    const values: unknown = JSON.parse(saved);
    const isSortOption = (value: unknown): value is SortOption => sortOptions.some((option) => option.value === value);
    if (!Array.isArray(values) || values.length > 2 || !values.every(isSortOption)
      || new Set(values.map((value) => sortOptions.find((option) => option.value === value)?.group)).size !== values.length)
      throw new Error("Ordenação de leads salva inválida.");
    return values;
  } catch (error) {
    console.warn("leads_sort_storage_read_failed", error);
    return [];
  }
}

function ScoreBadge({ score, showSource = false }: { score: number | null; showSource?: boolean }) {
  if (score === null) return <>—</>;
  const tone = scoreCategory(score);
  const label = tone === "hot" ? "Quente" : tone === "warm" ? "Morno" : "Frio";
  return <span className={`score-badge ${tone}`} title="Probabilidade de compra estimada pela IA (0 a 100)">{showSource ? `Nota da IA: ${score}` : `${score} · ${label}`}</span>;
}

export default function Leads({ organizationId, leads, loadError, onChanged, canImport, onOpenConversation }: { organizationId: string; leads: Lead[]; loadError: string; onChanged: () => Promise<void> | void; canImport: boolean; onOpenConversation?: (conversation: Conversation) => void }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState<SortOption[]>(() => readLeadSort(organizationId));
  const [draftSort, setDraftSort] = useState<SortOption[]>(sort);
  const [sortError, setSortError] = useState("");
  const [creating, setCreating] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFilters, setExportFilters] = useState<string[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState("");
  const [importError, setImportError] = useState("");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [conversationError, setConversationError] = useState<{ leadId: string; message: string } | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const sortDetails = useRef<HTMLDetailsElement>(null);
  const open = leads.find((l) => l.id === openId) ?? null;

  async function openConversation(lead: Lead) {
    setOpeningId(lead.id);
    setConversationError(null);
    try {
      const { results } = await api<{ results: Conversation[] }>(`/api/conversations?leadId=${encodeURIComponent(lead.id)}`);
      if (!results[0]) {
        setConversationError({ leadId: lead.id, message: "Nenhuma conversa de WhatsApp encontrada para este lead." });
        return;
      }
      onOpenConversation?.(results[0]);
    } catch (e) {
      setConversationError({ leadId: lead.id, message: errorMessage(e) });
    } finally {
      setOpeningId(null);
    }
  }

  async function importCsv(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setImportMessage("");
    setImportError("");
    if (file.size > 2_000_000) {
      setImportError("O arquivo CSV deve ter no máximo 2 MB.");
      return;
    }
    setImporting(true);
    try {
      const csv = await file.text();
      const firstLine = csv.split(/\r?\n/, 1)[0] ?? "";
      const delimiter = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
      const rows: string[][] = [];
      let row: string[] = [];
      let field = "";
      let quoted = false;
      for (let index = 0; index < csv.length; index++) {
        const character = csv[index]!;
        if (quoted) {
          if (character === '"' && csv[index + 1] === '"') {
            field += '"';
            index++;
          } else if (character === '"') quoted = false;
          else field += character;
        } else if (character === '"' && field.length === 0) quoted = true;
        else if (character === delimiter) {
          row.push(field.trim());
          field = "";
        } else if (character === "\n" || character === "\r") {
          if (character === "\r" && csv[index + 1] === "\n") index++;
          row.push(field.trim());
          if (row.some(Boolean)) rows.push(row);
          row = [];
          field = "";
        } else field += character;
      }
      row.push(field.trim());
      if (row.some(Boolean)) rows.push(row);
      const normalizeHeader = (value: string) => value
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
      const headers = (rows.shift() ?? []).map(normalizeHeader);
      const column = (...names: string[]) => headers.findIndex((value) => names.includes(value));
      const phoneColumn = column("telefone", "phone", "whatsapp", "celular");
      if (phoneColumn < 0) throw new Error("O CSV precisa ter uma coluna Telefone, Phone, WhatsApp ou Celular.");
      const nameColumn = column("nome", "name", "contato", "contact");
      const emailColumn = column("email", "mail", "emailaddress");
      const interestColumn = column("interesse", "produto", "product", "productinterest", "interesseproduto");
      const contacts = rows.map((values) => ({
        phone: values[phoneColumn] ?? "",
        name: nameColumn >= 0 ? values[nameColumn] ?? "" : "",
        email: emailColumn >= 0 ? values[emailColumn] ?? "" : "",
        productInterest: interestColumn >= 0 ? values[interestColumn] ?? "" : "",
      })).filter((contact) => contact.phone);
      if (contacts.length === 0) throw new Error("O arquivo não contém contatos com telefone.");
      if (contacts.length > 500) throw new Error("Importe no máximo 500 contatos por arquivo.");
      const result = await api<{ created: number; duplicates: number; invalid: number }>("/api/leads/import", {
        method: "POST",
        body: { contacts },
      });
      setImportMessage(`${result.created} importados · ${result.duplicates} duplicados · ${result.invalid} inválidos.`);
      await onChanged();
    } catch (e) {
      setImportError(errorMessage(e));
    } finally {
      setImporting(false);
    }
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortLeads(leads.filter((l) => (filter === "all" || l.status === filter)
      && (!q || `${l.name ?? ""} ${l.phone} ${l.email ?? ""} ${l.productInterest ?? ""}`.toLowerCase().includes(q))), sort);
  }, [leads, query, filter, sort]);
  const exportOptions = [
    { key: "all", label: "Todos os leads" },
    { key: "category:hot", label: "Quentes" },
    { key: "category:warm", label: "Mornos" },
    { key: "category:cold", label: "Frios" },
    { key: "category:unscored", label: "Sem classificação" },
    ...Object.entries(statusLabels)
      .filter(([status]) => status !== "hot" && status !== "sold")
      .map(([status, label]) => ({ key: `status:${status}`, label: `Etapa: ${label}` })),
    { key: "status:sold", label: "Vendas registradas" },
  ];
  const exportLeads = useMemo(() => {
    if (exportFilters.includes("all")) return leads;
    return leads.filter((lead) => exportFilters.some((selected) => {
      if (selected.startsWith("category:"))
        return leadCategory(lead) === selected.slice("category:".length);
      if (selected.startsWith("status:"))
        return lead.status === selected.slice("status:".length);
      return false;
    }));
  }, [leads, exportFilters]);

  function downloadCsv() {
    if (!exportLeads.length) return;
    const headers = [
      "Nome",
      "Telefone",
      "E-mail",
      "Produto de interesse",
      "Etapa",
      "Classificação",
      "Pontuação IA",
      "Valor da venda (R$)",
      "Origem",
      "Criado em",
    ];
    const categoryLabels: Record<string, string> = {
      hot: "Quente",
      warm: "Morno",
      cold: "Frio",
      unscored: "Sem classificação",
    };
    const csvCell = (value: string | number | null) => {
      const text = String(value ?? "");
      const safeText = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
      return `"${safeText.replace(/"/g, '""')}"`;
    };
    const rows = exportLeads.map((lead) => [
      lead.name,
      lead.phone,
      lead.email,
      lead.productInterest,
      statusLabels[lead.status] ?? lead.status,
      categoryLabels[leadCategory(lead)] ?? "",
      lead.aiScore,
      lead.saleCents === null ? "" : (lead.saleCents / 100).toFixed(2),
      lead.source,
      new Date(lead.createdAt).toLocaleString("pt-BR"),
    ]);
    const csv = [headers, ...rows].map((row) => row.map(csvCell).join(";")).join("\r\n");
    const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `leads-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setExportOpen(false);
  }

  function toggleSort(option: typeof sortOptions[number]) {
    setDraftSort((current) => {
      if (current.includes(option.value)) return current.filter((value) => value !== option.value);
      const sameGroup = current.findIndex((value) => sortOptions.find((item) => item.value === value)?.group === option.group);
      if (sameGroup < 0) return [...current, option.value];
      return current.map((value, index) => index === sameGroup ? option.value : value);
    });
  }

  function applySort() {
    try {
      window.localStorage.setItem(`avflow-leads-sort:${organizationId}`, JSON.stringify(draftSort));
      setSort(draftSort);
      setSortError("");
      if (sortDetails.current) sortDetails.current.open = false;
    } catch (error) {
      console.warn("leads_sort_storage_write_failed", error);
      setSortError("Não foi possível salvar a ordenação neste navegador.");
    }
  }

  return (
    <>
      <div className="page-heading">
        <div><h1>Leads</h1><p>{leads.length} no total</p></div>
        <div className="flex flex-wrap gap-2">
          <button className="button" onClick={() => setCreating(true)}><Plus size={18} /> Novo lead</button>
          {canImport && <>
            <button className="button secondary" onClick={() => { setExportFilters([]); setExportOpen(true); }}>Exportar CSV</button>
            <button className="button secondary" onClick={() => importInput.current?.click()} disabled={importing}><Upload size={16} /> {importing ? "Importando..." : "Importar CSV"}</button>
            <input ref={importInput} type="file" accept=".csv,text/csv" hidden onChange={(event) => void importCsv(event)} />
          </>}
        </div>
      </div>
      {importMessage && <p className="muted" role="status">{importMessage}</p>}
      {importError && <p className="auth-error" role="alert">{importError}</p>}
      <section className="panel leads-board-panel">
        <div className="toolbar">
          <div className="search small"><Search size={16} /><input placeholder="Buscar por nome, telefone ou interesse" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Buscar leads" /></div>
          <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filtrar por status">
            <option value="all">Todos os status</option>
            {Object.entries(statusLabels).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <details ref={sortDetails} className="leads-sort" onToggle={(event) => { if (event.currentTarget.open) { setDraftSort(sort); setSortError(""); } }} onKeyDown={(event) => { if (event.key === "Escape") event.currentTarget.open = false; }}>
            <summary className="button secondary"><ArrowDownUp size={16} aria-hidden="true" /> Organizar leads{sort.length > 0 && ` (${sort.length})`}</summary>
            <div className="leads-sort-popover">
              <strong>Ordenar dentro de cada coluna</strong>
              <p>Escolha uma opção de nota e uma de data. Com as duas, os leads são agrupados pelo dia de criação e ordenados pela nota dentro de cada dia (horário de Brasília).</p>
              {sortOptions.map((option) => {
                const index = draftSort.indexOf(option.value);
                return <label key={option.value} className="leads-sort-option">
                  <input type="checkbox" checked={index >= 0} onChange={() => toggleSort(option)} />
                  <span>{option.label}</span>
                </label>;
              })}
              {sortError && <p className="auth-error" role="alert">{sortError}</p>}
              <div className="leads-sort-actions">
                <button type="button" className="leads-sort-clear" onClick={() => setDraftSort([])}>Limpar seleção</button>
                <button type="button" className="button" onClick={applySort}>OK</button>
              </div>
            </div>
          </details>
        </div>
        {loadError && <p className="auth-error" role="alert">{loadError}</p>}
        <div className="leads-board-intro">
          <div>
            <h2>Qualificação dos leads</h2>
            <p>Leads com status Quente aparecem em Quentes; os demais são organizados pela nota da IA.</p>
          </div>
          <span>{visible.length} {visible.length === 1 ? "lead exibido" : "leads exibidos"}</span>
        </div>
        {!visible.length && <p className="leads-board-notice">{leads.length ? "Nenhum lead encontrado com esses filtros." : "Você ainda não tem leads. Clique em “Novo lead” para cadastrar o primeiro."}</p>}
        <p className="leads-board-scroll-hint">Deslize para o lado para ver todas as colunas</p>
        <div className="leads-board-scroll" role="region" aria-label="Colunas de qualificação dos leads" tabIndex={0}>
          <div className="leads-board">
            {scoreColumns.map(({ key, label, range, icon: Icon }) => {
              const columnLeads = visible.filter((lead) => leadCategory(lead) === key);
              return (
                <section key={key} className={`leads-column ${key}`} aria-labelledby={`leads-column-${key}`}>
                  <div className="leads-column-header">
                    <div className="leads-column-title">
                      <span className="leads-column-icon"><Icon size={16} aria-hidden="true" /></span>
                      <div><h3 id={`leads-column-${key}`}>{label}</h3><p>{range}</p></div>
                    </div>
                    <span className="leads-column-count" aria-label={`${columnLeads.length} ${columnLeads.length === 1 ? "lead" : "leads"}`}>{columnLeads.length}</span>
                  </div>
                  <div className="leads-column-cards">
                    {columnLeads.length ? columnLeads.map((lead) => (
                      <div key={lead.id} className="lead-board-card">
                        <button type="button" className="lead-card-details" onClick={() => { setConversationError(null); setOpenId(lead.id); }} aria-label={`Abrir lead ${lead.name || lead.phone}`}>
                        <div className="lead-card-top">
                          <span className="lead-card-avatar" aria-hidden="true">{Array.from((lead.name || "?").trim())[0]?.toLocaleUpperCase() || "?"}</span>
                          <span className="lead-card-person"><strong>{lead.name || "Sem nome"}</strong><span><Phone size={12} aria-hidden="true" />{lead.phone}</span></span>
                          <ChevronRight className="lead-card-arrow" size={16} aria-hidden="true" />
                        </div>
                        <div className="lead-card-interest"><span>INTERESSE</span><p>{lead.productInterest || "Interesse não informado"}</p></div>
                        <div className="lead-card-tags">
                          {lead.status === "hot" && scoreCategory(lead.aiScore) !== "hot" && <span className="tag">Status: Quente</span>}
                          {lead.aiScore !== null && <ScoreBadge score={lead.aiScore} showSource={lead.status === "hot" && scoreCategory(lead.aiScore) !== "hot"} />}
                        </div>
                        {lead.followUpAt && <div className="lead-card-followup"><CalendarClock size={13} aria-hidden="true" /> Follow-up: {new Date(lead.followUpAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}</div>}
                        </button>
                        <button type="button" className="lead-card-chat" onClick={() => void openConversation(lead)} disabled={openingId !== null} aria-label={`Abrir conversa de ${lead.name || lead.phone}`}>
                          <MessageCircle size={14} aria-hidden="true" /> {openingId === lead.id ? "Buscando..." : "Abrir conversa"}
                        </button>
                        {conversationError?.leadId === lead.id && !open && <p className="lead-card-error" role="alert">{conversationError.message}</p>}
                      </div>
                    )) : <p className="leads-column-empty">Nenhum lead nesta faixa</p>}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      </section>
      {creating && <NewLead onClose={() => setCreating(false)} onSaved={onChanged} />}
      {open && <LeadDetail lead={open} onClose={() => setOpenId(null)} onSaved={onChanged} onOpenConversation={onOpenConversation ? () => void openConversation(open) : undefined} openingConversation={openingId !== null} conversationError={conversationError?.leadId === open.id ? conversationError.message : ""} />}
      {exportOpen && <Modal title="Exportar leads em CSV" onClose={() => setExportOpen(false)}>
        <div className="space-y-4">
          <p className="text-sm text-slate-500">Selecione uma ou mais opções. Se marcar várias, serão exportados os leads que correspondam a qualquer uma delas.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {exportOptions.map(({ key, label }) => <label key={key} className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm">
              <input
                type="checkbox"
                checked={exportFilters.includes(key)}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setExportFilters((current) => {
                    if (checked && key === "all") return ["all"];
                    if (!checked) return current.filter((value) => value !== key);
                    return [...current.filter((value) => value !== "all"), key];
                  });
                }}
              />
              <span>{label}</span>
            </label>)}
          </div>
          <div className="flex items-center justify-between gap-3">
            <button className="button secondary" onClick={() => setExportFilters([])}>Limpar seleção</button>
            <span className="text-sm text-slate-500">{exportFilters.length ? `${exportLeads.length} leads encontrados` : "Selecione ao menos uma opção"}</span>
          </div>
          <button className="button" onClick={downloadCsv} disabled={!exportLeads.length}>Baixar CSV</button>
        </div>
      </Modal>}
    </>
  );
}
