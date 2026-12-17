import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react"

import {
  ArrowLeft,
  ArrowUpLeft,
  Check,
  CheckCheck,
  Circle,
  Download,
  ExternalLink,
  Info,
  MessageCircle,
  MoreVertical,
  Paperclip,
  Search,
  Send,
  X,
  Zap,
} from "lucide-react"

import { Boxes } from "lucide-react"

import {
  api,
  editableStatuses,
  errorMessage,
  statusLabels,
  toLocalInput,
  type Member,
  type Team,
} from "./api"
import { displayMessage } from "./messageDisplay"
import { clipboardImage } from "./inboxClipboard"
import type { Branding } from "./Branding"
import { QuickReplyForm, type QuickReply } from "./QuickReplies"
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  sidebarWidthLimit,
} from "./inboxResize"

const SIDEBAR_WIDTH_KEY = "avflow-inbox-sidebar-width"

function savedSidebarWidth() {
  try {
    const saved = window.localStorage.getItem(SIDEBAR_WIDTH_KEY)
    const width = saved === null ? DEFAULT_SIDEBAR_WIDTH : Number(saved)
    return Number.isFinite(width) && width > 0 ? width : DEFAULT_SIDEBAR_WIDTH
  } catch (error) {
    console.warn("inbox_sidebar_storage_read_failed", error)
    return DEFAULT_SIDEBAR_WIDTH
  }
}

type CatalogItem = {
  id: string
  name: string
  version: string | null
  status: string
  authorized: boolean
  images: Array<{ id: string; isPrimary: boolean }>
}

export type Conversation = {
  id: string

  unread: number

  lastMessageAt: string | null

  name: string | null

  phone: string

  preview: string | null
  previewType: string | null

  leadId: string | null
  leadStatus: string | null
  productInterest: string | null
  nextAction: string | null
  followUpAt: string | null
  leadNotes: string | null
  lossReason: string | null
  aiScore: number | null
  aiSummary: string | null

  humanRequestedAt?: string | null
  priority: number
  assignedTo: string | null
  aiState: "IA_ATIVA" | "HUMANO"
}

type Message = {
  id: string

  direction: "inbound" | "outbound"

  type: string

  body: string | null

  status: string

  errorCode: string | null
  errorMessage: string | null
  origin: string
  referralJson: string | null

  hasMedia: number

  mediaFilename: string | null

  at: string
}

type Thread = {
  messages: Message[]

  windowOpen: boolean

  windowEndsAt: string | null
}

const statusText: Record<string, string> = {
  queued: "Enviando",

  accepted: "Enviada",

  sent: "Enviada",

  delivered: "Entregue",

  read: "Lida",

  failed: "Falhou",
}

const time = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleTimeString("pt-BR", {
        hour: "2-digit",

        minute: "2-digit",
      })
    : ""

const mediaLabel = /^\[(Imagem|Figurinha|Áudio|Vídeo)\]\s*/

const temperature: Record<string, string> = {
  hot: "Quente",
  negotiating: "Negociando",
  qualified: "Qualificado",
  follow_up: "Follow-up",
  financial_pending: "Pendência financeira",
  cold: "Frio",
}

const avatarColors = [
  ["#1b6e4d", "#d9f2e6"],
  ["#1f5f99", "#dcebfa"],
  ["#8a4b9c", "#f1e1f6"],
  ["#a8541a", "#fbe6d3"],
  ["#2b7a78", "#d6f1ef"],
  ["#a1335c", "#fbdfe9"],
  ["#5a5fa8", "#e3e4f8"],
  ["#7a6a14", "#f6efc9"],
  ["#b23a3a", "#fbdcdc"],
  ["#3f6b2a", "#e2f1d6"],
]

const avatarStyle = (seed: string) => {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  const [color, background] = avatarColors[hash % avatarColors.length]
  return { color, background }
}

const initials = (name: string) =>
  name

    .trim()

    .split(/\s+/)

    .slice(0, 2)

    .map((part) => part[0]?.toLocaleUpperCase() ?? "")

    .join("") || "?"

export default function Inbox({
  connected,

  onRead,
  onExit,
  isAdmin,
  canUseAi,
  branding,
  initialConversation = null,
}: {
  connected: boolean
  isAdmin: boolean
  canUseAi: boolean
  branding: Branding | null
  initialConversation?: Conversation | null

  onRead: () => void
  onExit: () => void
}) {
  const [list, setList] = useState<Conversation[]>(initialConversation ? [initialConversation] : [])

  const [activeId, setActiveId] = useState<string | null>(initialConversation?.id ?? null)

  const [thread, setThread] = useState<Thread | null>(null)

  const [query, setQuery] = useState("")

  const [listFilter, setListFilter] = useState<"all" | "unread">("all")

  const [error, setError] = useState("")

  const [sending, setSending] = useState(false)

  const [file, setFile] = useState<File | null>(null)

  const [catalogOpen, setCatalogOpen] = useState(false)

  const [catalogItems, setCatalogItems] = useState<CatalogItem[]>([])

  const [selected, setSelected] = useState<string[]>([])
  const [members, setMembers] = useState<Member[]>([])
  const [assigning, setAssigning] = useState(false)
  const [assignmentNotice, setAssignmentNotice] = useState("")
  const [clearingRequests, setClearingRequests] = useState(false)
  const [markingAllRead, setMarkingAllRead] = useState(false)
  const [requestsNotice, setRequestsNotice] = useState("")
  const [contextMenu, setContextMenu] = useState<{
    kind: "conversation" | "message"
    id: string
    x: number
    y: number
  } | null>(null)
  const [leadEditor, setLeadEditor] = useState<Conversation | null>(null)
  const [leadSaving, setLeadSaving] = useState(false)
  const [leadEditorError, setLeadEditorError] = useState("")
  const [quickOpen, setQuickOpen] = useState(false)
  const [quickCreate, setQuickCreate] = useState(false)
  const [quickBusy, setQuickBusy] = useState(false)
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([])
  const [quickQuery, setQuickQuery] = useState("")

  async function toggleQuickReplies() {
    if (quickOpen) {
      setQuickOpen(false)
      setQuickCreate(false)
      return
    }
    setQuickOpen(true)
    setCatalogOpen(false)
    setQuickCreate(false)
    setQuickQuery("")
    setError("")
    try {
      setQuickReplies(
        (await api<{ results: QuickReply[] }>("/api/quick-replies")).results,
      )
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  async function createQuickReply(title: string, body: string) {
    setQuickBusy(true)
    setError("")
    try {
      await api("/api/quick-replies", { method: "POST", body: { title, body } })
      setQuickReplies(
        (await api<{ results: QuickReply[] }>("/api/quick-replies")).results,
      )
      setQuickCreate(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setQuickBusy(false)
    }
  }

  function insertQuickReply(body: string) {
    const input = composer.current
    if (!input) return
    const start = input.selectionStart
    const end = input.selectionEnd
    if (input.value.length - (end - start) + body.length > 4096) {
      setError("A mensagem combinada ultrapassa o limite de 4096 caracteres.")
      return
    }
    input.setRangeText(body, start, end, "end")
    setQuickOpen(false)
    fitComposer()
    input.focus()
  }
  const shellRef = useRef<HTMLElement>(null)
  const [sidebarWidth, setSidebarWidth] = useState(savedSidebarWidth)
  const [containerWidth, setContainerWidth] = useState(0)
  const displayedWidth = containerWidth
    ? clampSidebarWidth(sidebarWidth, containerWidth)
    : DEFAULT_SIDEBAR_WIDTH

  useEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    const observer = new ResizeObserver((entries) =>
      setContainerWidth(entries[0].contentRect.width),
    )
    observer.observe(shell)
    return () => observer.disconnect()
  }, [])

  function resizeSidebar(width: number) {
    const size = shellRef.current?.getBoundingClientRect().width
    if (!size) return
    const next = clampSidebarWidth(width, size)
    setSidebarWidth(next)
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next))
    } catch (error) {
      console.warn("inbox_sidebar_storage_write_failed", error)
    }
  }

  function showMenu(
    kind: "conversation" | "message",
    id: string,
    x: number,
    y: number,
  ) {
    setContextMenu({
      kind,
      id,
      x: Math.max(8, Math.min(x, window.innerWidth - 270)),
      y: Math.max(8, Math.min(y, window.innerHeight - 290)),
    })
  }

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    window.addEventListener("click", close)
    window.addEventListener("keydown", escape)
    window.addEventListener("scroll", close, true)
    return () => {
      window.removeEventListener("click", close)
      window.removeEventListener("keydown", escape)
      window.removeEventListener("scroll", close, true)
    }
  }, [contextMenu])

  async function markConversation(id: string, read: boolean) {
    setContextMenu(null)
    setError("")
    try {
      await api(`/api/conversations/${id}/${read ? "read" : "unread"}`, { method: "POST" })
      if (!read && activeId === id) {
        initialConversationPending.current = false
        setActiveId(null)
        setThread(null)
      }
      await loadList()
      onRead()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  async function markAllRead() {
    setMarkingAllRead(true)
    setError("")
    setRequestsNotice("")
    try {
      const { marked } = await api<{ marked: number }>("/api/conversations/read-all", { method: "POST" })
      if (!Number.isInteger(marked) || marked < 0)
        throw new Error("O servidor não confirmou quantas conversas foram marcadas como lidas.")
      await loadList()
      onRead()
      setRequestsNotice(marked === 0 ? "Nenhuma conversa não lida." : `${marked} ${marked === 1 ? "conversa marcada" : "conversas marcadas"} como lida${marked === 1 ? "" : "s"}.`)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setMarkingAllRead(false)
    }
  }

  async function clearHumanRequest(id: string) {
    setContextMenu(null)
    setError("")
    try {
      await api(`/api/conversations/${id}/human-request`, { method: "DELETE" })
      await loadList()
      onRead()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  async function clearAllHumanRequests() {
    setClearingRequests(true)
    setError("")
    setRequestsNotice("")
    try {
      const { cleared } = await api<{ cleared: number }>("/api/conversations/human-requests", { method: "DELETE" })
      await loadList()
      onRead()
      setRequestsNotice(cleared === 0 ? "Nenhum aviso para remover." : `${cleared} ${cleared === 1 ? "aviso removido" : "avisos removidos"}.`)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setClearingRequests(false)
    }
  }

  async function togglePriority(id: string) {
    const conversation = list.find((item) => item.id === id)
    if (!conversation) return

    setContextMenu(null)
    setError("")
    try {
      await api(`/api/conversations/${id}/priority`, {
        method: "POST",
        body: { priority: !conversation.priority },
      })
      await loadList()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  async function removeItem(kind: "conversation" | "message", id: string) {
    setContextMenu(null)
    const label =
      kind === "conversation"
        ? "esta conversa, o histórico e as notas internas"
        : "esta mensagem"
    if (
      !window.confirm(
        `Excluir ${label} permanentemente do AV Flow? Isso não apaga no WhatsApp do cliente.`,
      )
    )
      return
    setError("")
    try {
      await api(
        kind === "conversation"
          ? `/api/conversations/${id}`
          : `/api/messages/${id}`,
        { method: "DELETE" },
      )
      if (kind === "conversation" && activeId === id) {
        initialConversationPending.current = false
        setActiveId(null)
        setThread(null)
      } else if (activeId) await loadThread(activeId)
      await loadList()
      onRead()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  useEffect(() => {
    api<Team>("/api/team")
      .then((team) =>
        setMembers(team.members.filter((member) => member.status === "active")),
      )
      .catch((e) => setError(errorMessage(e)))
  }, [])

  async function assign(id: string, assignedTo: string | null) {
    setAssigning(true)
    setError("")
    setAssignmentNotice("")
    try {
      const result = await api<{ warning?: string; notice?: string }>(
        `/api/conversations/${id}/assignment`,
        {
        method: "POST",
        body: { assignedTo },
        },
      )
      await loadList()
      await loadThread(id)
      setAssignmentNotice(
        result.warning ??
          result.notice ??
          (assignedTo
            ? canUseAi ? "Conversa atribuída. A IA está pausada." : "Conversa atribuída."
            : "Conversa devolvida à IA."),
      )
    } catch (e) {
      setError(errorMessage(e))
      await loadList()
    } finally {
      setAssigning(false)
    }
  }

  async function toggleCatalog() {
    const next = !catalogOpen
    setQuickOpen(false)
    setCatalogOpen(next)
    setSelected([])
    if (!next) return
    try {
      const data = await api<{ products: CatalogItem[] }>(
        "/api/catalog/products",
      )
      setCatalogItems(
        data.products.filter(
          (p) => p.status === "approved" && p.authorized && p.images.length,
        ),
      )
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  async function sendCatalog(productIds: string[] | null) {
    if (!activeId) return
    setCatalogOpen(false)
    setSending(true)
    setError("")
    setAssignmentNotice("")
    try {
      await api("/api/catalog/send", {
        method: "POST",
        body: {
          conversationId: activeId,
          ...(productIds ? { productIds } : {}),
        },
      })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      await loadThread(activeId)
      void loadList()
      setSending(false)
    }
  }

  const fileInput = useRef<HTMLInputElement>(null)

  const bottom = useRef<HTMLDivElement>(null)

  const composer = useRef<HTMLTextAreaElement>(null)

  // Ajusta a altura ao conteúdo (até ~6 linhas).
  const fitComposer = () => {
    const el = composer.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`
  }

  const loadList = useCallback(async () => {
    try {
      const conversations = (await api<{ results: Conversation[] }>("/api/conversations")).results
      if (initialConversation && activeId === initialConversation.id && !conversations.some((item) => item.id === initialConversation.id)) {
        const target = (await api<{ results: Conversation[] }>(`/api/conversations?conversationId=${encodeURIComponent(initialConversation.id)}`)).results
          .find((item) => item.id === initialConversation.id)
        if (target) conversations.push(target)
        else {
          initialConversationPending.current = false
          setActiveId((current) => current === initialConversation.id ? null : current)
          setError("A conversa selecionada não está mais disponível.")
        }
      }
      setList(conversations)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [activeId, initialConversation])

  const loadThread = useCallback(async (id: string) => {
    try {
      setThread(await api<Thread>(`/api/conversations/${id}/messages`))
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  const openedInitialConversation = useRef(false)
  const initialConversationPending = useRef(true)
  const onReadRef = useRef(onRead)
  onReadRef.current = onRead
  useEffect(() => {
    if (!initialConversation || openedInitialConversation.current) return
    openedInitialConversation.current = true
    void (async () => {
      try {
        const initialThread = await api<Thread>(`/api/conversations/${initialConversation.id}/messages`)
        if (!initialConversationPending.current) return
        setThread(initialThread)
        await api(`/api/conversations/${initialConversation.id}/read`, { method: "POST" })
        void loadList()
        onReadRef.current()
      } catch (e) {
        if (initialConversationPending.current) setError(errorMessage(e))
      }
    })()
  }, [initialConversation, loadList])

  function editLead(id: string) {
    setContextMenu(null)
    const conversation = list.find((item) => item.id === id)
    if (!conversation?.leadId) {
      setError("Não foi possível localizar o lead desta conversa.")
      return
    }
    setLeadEditorError("")
    setLeadEditor(conversation)
  }

  async function saveLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!leadEditor?.leadId) return

    const form = new FormData(event.currentTarget)
    const followUpValue = String(form.get("followUpAt") ?? "")
    const followUpDate = followUpValue ? new Date(followUpValue) : null
    if (followUpDate && Number.isNaN(followUpDate.getTime())) {
      setLeadEditorError("Informe uma data e hora válidas para o follow-up.")
      return
    }

    setLeadSaving(true)
    setLeadEditorError("")
    try {
      await api(`/api/leads/${leadEditor.leadId}`, {
        method: "PATCH",
        body: {
          ...(leadEditor.leadStatus === "sold"
            ? {}
            : { status: String(form.get("status") ?? leadEditor.leadStatus) }),
          productInterest: String(form.get("productInterest") ?? ""),
          nextAction: String(form.get("nextAction") ?? ""),
          followUpAt: followUpDate?.toISOString() ?? null,
          lossReason: String(form.get("lossReason") ?? ""),
          notes: String(form.get("notes") ?? ""),
        },
      })
      await loadList()
      setLeadEditor(null)
    } catch (e) {
      setLeadEditorError(errorMessage(e))
    } finally {
      setLeadSaving(false)
    }
  }

  useEffect(() => {
    void loadList()

    const timer = setInterval(() => {
      if (!document.hidden) {
        void loadList()

        if (activeId) void loadThread(activeId)
      }
    }, 8000)

    return () => clearInterval(timer)
  }, [loadList, loadThread, activeId])

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end", behavior: "smooth" })
  }, [thread?.messages.length])

  async function open(id: string) {
    initialConversationPending.current = false
    if (id !== activeId) setFile(null)
    setActiveId(id)
    setQuickOpen(false)
    setQuickCreate(false)

    setThread(null)

    setError("")
    setAssignmentNotice("")

    await loadThread(id)

    await api(`/api/conversations/${id}/read`, { method: "POST" }).catch(
      () => undefined,
    )

    void loadList()

    onRead()
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    const body = composer.current?.value.trim() ?? ""

    if ((!body && !file) || !activeId) return

    setSending(true)

    setError("")

    try {
      if (file) {
        const form = new FormData()
        form.set("file", file)
        form.set("caption", body)

        const response = await fetch(
          `/api/conversations/${activeId}/attachments`,
          { method: "POST", credentials: "same-origin", body: form },
        )

        if (!response.ok) {
          const data = (await response.json().catch(() => ({}))) as {
            error?: string
          }
          throw new Error(data.error ?? "Não foi possível enviar o arquivo.")
        }

        setFile(null)
      } else {
        await api(`/api/conversations/${activeId}/messages`, {
          method: "POST",

          body: { body },
        })
      }

      if (composer.current) {
        composer.current.value = ""
        fitComposer()
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      await loadThread(activeId)

      void loadList()

      setSending(false)

      composer.current?.focus()
    }
  }

  const active = list.find((conversation) => conversation.id === activeId)
  const activeUnread = active?.unread ?? 0
  const readInFlight = useRef(new Set<string>())

  useEffect(() => {
    if (!activeId || activeUnread === 0) return

    const markActiveConversationRead = () => {
      if (document.hidden || !document.hasFocus() || readInFlight.current.has(activeId)) return

      readInFlight.current.add(activeId)
      void api(`/api/conversations/${activeId}/read`, { method: "POST" })
        .then(() => {
          setList((current) =>
            current.map((conversation) =>
              conversation.id === activeId ? { ...conversation, unread: 0 } : conversation,
            ),
          )
          onReadRef.current()
        })
        .catch((e) => setError(errorMessage(e)))
        .finally(() => readInFlight.current.delete(activeId))
    }

    markActiveConversationRead()
    window.addEventListener("focus", markActiveConversationRead)
    document.addEventListener("visibilitychange", markActiveConversationRead)
    return () => {
      window.removeEventListener("focus", markActiveConversationRead)
      document.removeEventListener("visibilitychange", markActiveConversationRead)
    }
  }, [activeId, activeUnread, active?.lastMessageAt])

  const filtered = list.filter((conversation) =>
    (listFilter === "all" || conversation.unread > 0) &&
    `${conversation.name ?? ""} ${conversation.phone} ${conversation.preview ?? ""}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  )
  const unreadConversations = list.filter((conversation) => conversation.unread > 0).length

  return (
    <div className="inbox-fullscreen">
      <div className="inbox-topbar">
        <div className="inbox-brand">
          <img className="inbox-brand-mark" src={branding?.logo ?? "/app-icon.png"} alt="" />
          {branding?.displayName ? (
            <b>{branding.displayName}</b>
          ) : (
            <b>AV Flow <span>CRM</span></b>
          )}
          <i />
          <span>WhatsApp</span>
        </div>
        <div className="inbox-topbar-actions">
          <a
            className="inbox-open-web"
            href="https://web.whatsapp.com/"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Abrir WhatsApp Web em outra aba"
            title="Abrir WhatsApp Web em outra aba"
          >
            <ExternalLink size={16} aria-hidden="true" />
            <span>WhatsApp Web</span>
          </a>
          <button type="button" className="inbox-exit" onClick={onExit} aria-label="Voltar ao CRM" title="Voltar ao CRM">
            <ArrowUpLeft size={17} />
            <span>Voltar ao CRM</span>
          </button>
        </div>
      </div>
      <section
        ref={shellRef}
        className={`inbox-shell${activeId ? " has-active" : ""}`}
        aria-label="Caixa de entrada do WhatsApp"
        style={
          { "--inbox-sidebar-width": `${displayedWidth}px` } as CSSProperties
        }
      >
      <aside className="inbox-sidebar" id="inbox-conversation-list">
        <div className="inbox-sidebar-head">
          <div>
            <h2>Conversas</h2>
            <span>
              {list.length} {list.length === 1 ? "conversa" : "conversas"}
            </span>
          </div>
          <span className="inbox-live" title="Sincronização automática">
            <Circle size={8} fill="currentColor" /> Ao vivo
          </span>
        </div>
        <label className="inbox-search">
          <Search size={17} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Pesquisar conversa"
            aria-label="Buscar conversa"
          />
        </label>
        <div className="inbox-filters" aria-label="Filtros de conversas">
          <button type="button" className={listFilter === "all" ? "selected" : ""} aria-pressed={listFilter === "all"} onClick={() => setListFilter("all")}>
            Todas
          </button>
          <button type="button" className={listFilter === "unread" ? "selected" : ""} aria-pressed={listFilter === "unread"} onClick={() => setListFilter("unread")}>
            Não lidas{unreadConversations > 0 ? ` ${unreadConversations}` : ""}
          </button>
        </div>
        <button type="button" className="inbox-clear-requests" onClick={() => void markAllRead()} disabled={markingAllRead} title="Marca todas as conversas da empresa como lidas para a equipe, independentemente dos filtros">
          {markingAllRead ? "Marcando como lidas..." : "Marcar todas como lidas"}
        </button>
        <button type="button" className="inbox-clear-requests" onClick={() => void clearAllHumanRequests()} disabled={clearingRequests} title="Remove os avisos de todas as conversas, sem alterar o atendimento">
          {clearingRequests ? "Removendo avisos..." : "Remover todos os avisos da equipe"}
        </button>
        {requestsNotice && <p className="inbox-requests-notice" role="status">{requestsNotice}</p>}
        {error && !active && (
          <p className="inbox-error" role="alert">
            {error}
          </p>
        )}
        {filtered.length ? (
          <div className="inbox-conversations" role="list">
            {filtered.map((conversation) => {
              const label = conversation.name ?? conversation.phone

              return (
                  <div
                    className="inbox-conversation-wrap"
                    key={conversation.id}
                  >
                <button
                  type="button"
                  role="listitem"
                  className={`inbox-conversation${
                    conversation.id === activeId ? " selected" : ""
                  }`}
                  onClick={() => void open(conversation.id)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        showMenu(
                          "conversation",
                          conversation.id,
                          event.clientX,
                          event.clientY,
                        )
                      }}
                >
                  <span
                    className="inbox-avatar"
                    style={avatarStyle(conversation.phone)}
                  >
                    {initials(label)}
                  </span>
                  <span className="inbox-conversation-copy">
                    <span className="inbox-conversation-top">
                      <b>{label}</b>
                      {conversation.priority === 1 && (
                        <span className="inbox-priority">Prioridade</span>
                      )}
                      {conversation.humanRequestedAt && (
                            <span className="inbox-human">
                              Precisa da equipe
                            </span>
                      )}
                      {conversation.leadStatus &&
                        temperature[conversation.leadStatus] && (
                          <span
                            className={`inbox-temp ${conversation.leadStatus}`}
                          >
                            {temperature[conversation.leadStatus]}
                          </span>
                        )}
                      <time>{time(conversation.lastMessageAt)}</time>
                    </span>
                    <span className="inbox-conversation-bottom">
                          <span>
                            {displayMessage(
                              conversation.preview,
                              conversation.previewType,
                            ) || conversation.phone}
                          </span>
                      {conversation.unread > 0 && (
                        <em>{conversation.unread}</em>
                      )}
                    </span>
                  </span>
                </button>
                    <button
                      type="button"
                      className="inbox-item-menu"
                      aria-label={`Opções da conversa ${label}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        const box = event.currentTarget.getBoundingClientRect()
                        showMenu(
                          "conversation",
                          conversation.id,
                          box.left,
                          box.bottom,
                        )
                      }}
                    >
                  <MoreVertical size={16} />
                </button>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="inbox-list-empty">
            <span className="inbox-empty-icon">
              <MessageCircle size={22} />
            </span>
            <b>
              {list.length
                ? listFilter === "unread" && !query.trim()
                  ? "Nenhuma conversa não lida"
                  : "Nenhum resultado"
                : connected
                  ? "Tudo tranquilo por aqui"
                  : "Conecte seu WhatsApp"}
            </b>
            <p>
              {list.length
                ? listFilter === "unread" && !query.trim()
                  ? "As conversas não lidas aparecerão aqui."
                  : "Tente buscar por outro nome ou telefone."
                : connected
                  ? "Quando um cliente enviar uma mensagem, a conversa aparecerá aqui."
                  : "Conecte um número nas configurações para receber e responder mensagens."}
            </p>
          </div>
        )}
      </aside>

      <div
        className="inbox-resizer"
        role="separator"
        aria-label="Ajustar largura da lista de conversas"
        aria-orientation="vertical"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={
            containerWidth
              ? sidebarWidthLimit(containerWidth)
              : DEFAULT_SIDEBAR_WIDTH
          }
        aria-valuenow={displayedWidth}
        aria-valuetext={`${displayedWidth} pixels`}
        aria-controls="inbox-conversation-list"
        tabIndex={0}
        title="Arraste para ajustar a lista de conversas"
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
            resizeSidebar(
              event.clientX -
                (shellRef.current?.getBoundingClientRect().left ?? 0),
            )
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
            resizeSidebar(
              event.clientX -
                (shellRef.current?.getBoundingClientRect().left ?? 0),
            )
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.releasePointerCapture(event.pointerId)
        }}
        onDoubleClick={() => resizeSidebar(DEFAULT_SIDEBAR_WIDTH)}
        onKeyDown={(event) => {
          const change = event.shiftKey ? 50 : 10
            if (event.key === "ArrowLeft")
              resizeSidebar(displayedWidth - change)
            else if (event.key === "ArrowRight")
              resizeSidebar(displayedWidth + change)
          else if (event.key === "Home") resizeSidebar(MIN_SIDEBAR_WIDTH)
            else if (event.key === "End")
              resizeSidebar(sidebarWidthLimit(containerWidth))
          else return
          event.preventDefault()
        }}
      />

      <div className="inbox-chat">
        {active ? (
          <>
            <header className="inbox-chat-head">
              <button
                type="button"
                className="inbox-back"
                aria-label="Voltar para conversas"
                onClick={() => {
                  initialConversationPending.current = false
                  setActiveId(null)

                  setThread(null)

                  setError("")
                }}
              >
                <ArrowLeft size={19} />
              </button>
              <span
                className="inbox-avatar"
                style={avatarStyle(active.phone)}
              >
                {initials(active.name ?? active.phone)}
              </span>
              <span className="inbox-contact">
                <b>{active.name ?? active.phone}</b>
                <small>{active.phone}</small>
              </span>
              <label className="inbox-assignment">
                <span>Destinar para</span>
                <select
                  aria-label="Destinar conversa para"
                  value={active.assignedTo ?? ""}
                  disabled={assigning}
                    onChange={(event) =>
                      void assign(active.id, event.target.value || null)
                    }
                >
                  <option value="" disabled={!canUseAi}>{canUseAi ? "Assistente de IA" : "Sem responsável"}</option>
                    {active.assignedTo &&
                      !members.some(
                        (member) => member.id === active.assignedTo,
                      ) && (
                        <option value={active.assignedTo}>
                          Membro indisponível
                        </option>
                  )}
                    {members.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.name}
                      </option>
                    ))}
                </select>
                {canUseAi && active.aiState === "HUMANO" && (
                  <>
                    <small className="inbox-ai-paused">
                      IA pausada após intervenção humana
                    </small>
                    <button
                      type="button"
                      disabled={assigning}
                      onClick={() => void assign(active.id, null)}
                    >
                      Retomar IA
                    </button>
                  </>
                )}
              </label>
              <button
                type="button"
                className="inbox-head-action"
                aria-label="Informações da conversa"
                title="Conversa do WhatsApp"
              >
                <Info size={19} />
              </button>
              <button
                type="button"
                className="inbox-head-action"
                aria-label="Mais opções"
                title="Mais opções"
                  aria-expanded={
                    contextMenu?.kind === "conversation" &&
                    contextMenu.id === active.id
                  }
                onClick={(event) => {
                  event.stopPropagation()
                  const box = event.currentTarget.getBoundingClientRect()
                  showMenu("conversation", active.id, box.left, box.bottom)
                }}
              >
                <MoreVertical size={19} />
              </button>
            </header>

              {assignmentNotice && (
                <p className="inbox-assignment-notice" role="status">
                  {assignmentNotice}
                </p>
              )}
            <div className="inbox-message-area">
              <div className="inbox-day-label">Mensagens</div>
              {thread?.messages.map((message) => (
                <div
                  key={message.id}
                  className={`inbox-message-row ${message.direction}`}
                    onContextMenu={(event) => {
                      if (isAdmin) {
                        event.preventDefault()
                        showMenu(
                          "message",
                          message.id,
                          event.clientX,
                          event.clientY,
                        )
                      }
                    }}
                >
                  <div className={`inbox-bubble ${message.direction}`}>
                      {isAdmin && (
                        <button
                          type="button"
                          className="inbox-message-menu"
                          aria-label="Opções da mensagem"
                          onClick={(event) => {
                            event.stopPropagation()
                            const box =
                              event.currentTarget.getBoundingClientRect()
                            showMenu(
                              "message",
                              message.id,
                              box.left,
                              box.bottom,
                            )
                          }}
                        >
                      <MoreVertical size={14} />
                        </button>
                      )}
                    {message.origin === "business_app" && (
                        <small className="inbox-message-origin">
                      Enviada pelo WhatsApp Business
                        </small>
                    )}
                    {message.referralJson && (
                        <small className="inbox-message-origin">
                      Contato iniciado por anúncio da Meta
                        </small>
                    )}
                    {message.hasMedia &&
                    (message.type === "image" ||
                      message.type === "sticker") ? (
                      <img
                        className="inbox-image"
                        src={`/api/messages/${message.id}/media?inline=1`}
                          alt={
                            message.type === "sticker" ? "Figurinha" : "Imagem"
                          }
                        loading="lazy"
                      />
                    ) : null}
                    {message.hasMedia && message.type === "audio" ? (
                      <audio
                        className="inbox-audio"
                        controls
                        preload="none"
                        src={`/api/messages/${message.id}/media?inline=1`}
                      />
                    ) : null}
                    {message.hasMedia && message.type === "video" ? (
                      <video
                        className="inbox-image"
                        controls
                        preload="metadata"
                        src={`/api/messages/${message.id}/media?inline=1`}
                      />
                    ) : null}
                    {message.body &&
                    !(
                      message.hasMedia &&
                      ["image", "sticker", "audio", "video"].includes(
                        message.type,
                      ) &&
                      !message.body.replace(mediaLabel, "")
                    ) ? (
                      <p>
                        {message.hasMedia &&
                        ["image", "sticker", "audio", "video"].includes(
                          message.type,
                        )
                          ? message.body.replace(mediaLabel, "")
                          : displayMessage(message.body, message.type)}
                      </p>
                    ) : null}
                    {message.hasMedia ? (
                      <a
                        className="inbox-download"
                        href={`/api/messages/${message.id}/media`}
                        download
                      >
                        <Download size={15} />
                        Baixar {message.mediaFilename ?? "arquivo"}
                      </a>
                    ) : null}
                    <span className="inbox-message-meta">
                      <time>{time(message.at)}</time>
                      {message.direction === "outbound" &&
                        (message.status === "read" ||
                        message.status === "delivered" ? (
                          <CheckCheck
                            size={15}
                            className="inbox-read-check"
                            aria-label={statusText[message.status]}
                          />
                        ) : (
                          <Check
                            size={14}
                            aria-label={
                              statusText[message.status] ?? message.status
                            }
                          />
                        ))}
                      {message.status === "failed" && (
                          <span
                            className="inbox-failed"
                            title={message.errorMessage ?? undefined}
                            aria-label={[
                              "Falhou",
                              message.errorCode,
                              message.errorMessage,
                            ]
                              .filter(Boolean)
                              .join(": ")}
                          >
                          Falhou
                          {message.errorCode ? ` (${message.errorCode})` : ""}
                        </span>
                      )}
                      {message.errorCode === "missing_message_id" && (
                        <span
                          className="inbox-failed"
                          title={message.errorMessage ?? undefined}
                          aria-label={`Sem confirmação da Meta: ${message.errorMessage ?? ""}`}
                        >
                          Sem confirmação da Meta
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              ))}
              {thread?.messages.length === 0 && (
                <div className="inbox-thread-empty">
                  <MessageCircle size={20} />
                  <span>Esta conversa ainda não tem mensagens.</span>
                </div>
              )}
              <div ref={bottom} />
            </div>

            {error && (
              <p className="inbox-error chat-error" role="alert">
                {error}
              </p>
            )}
            {thread && !thread.windowOpen && (
              <div className="inbox-window-note">
                <Info size={16} />
                <span>
                  A janela de atendimento de 24 horas terminou. O cliente
                  precisa enviar uma nova mensagem para você responder.
                </span>
              </div>
            )}
              <form className="inbox-composer" onSubmit={send}>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  onChange={(event) => {
                    setFile(event.target.files?.[0] ?? null)
                    event.target.value = ""
                  }}
                />
                <button
                  type="button"
                  className="inbox-attach"
                  disabled={sending || !thread?.windowOpen}
                  onClick={() => fileInput.current?.click()}
                  aria-label="Anexar arquivo"
                  title="Anexar arquivo"
                >
                  <Paperclip size={19} />
                </button>
                <span className="inbox-catalog">
                  <button
                    type="button"
                    className="inbox-attach"
                    disabled={sending || !thread?.windowOpen}
                    onClick={() => void toggleCatalog()}
                    aria-label="Enviar catálogo"
                    title="Enviar catálogo ou modelo"
                  >
                    <Boxes size={19} />
                  </button>
                  {catalogOpen && (
                    <div className="inbox-catalog-menu" role="menu">
                      {catalogItems.length === 0 ? (
                        <p>Nenhum modelo aprovado com foto.</p>
                      ) : (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            className="all"
                            onClick={() => void sendCatalog(null)}
                          >
                            Catálogo completo ({catalogItems.length})
                          </button>
                          <div className="inbox-catalog-grid">
                            {catalogItems.map((p) => {
                              const on = selected.includes(p.id)
                              const photo =
                                p.images.find((i) => i.isPrimary) ?? p.images[0]
                              return (
                                <button
                                  type="button"
                                  key={p.id}
                                  className={
                                    on
                                      ? "inbox-catalog-card on"
                                      : "inbox-catalog-card"
                                  }
                                  aria-pressed={on}
                                  onClick={() =>
                                    setSelected((s) =>
                                      s.includes(p.id)
                                        ? s.filter((x) => x !== p.id)
                                        : [...s, p.id],
                                    )
                                  }
                                >
                                  <img
                                    src={`/api/catalog/images/${photo.id}`}
                                    alt=""
                                    loading="lazy"
                                  />
                                  <span>
                                    {p.name}
                                    {p.version ? ` ${p.version}` : ""}
                                  </span>
                                  {on && <em>✓</em>}
                                </button>
                              )
                            })}
                          </div>
                          <button
                            type="button"
                            className="all send"
                            disabled={!selected.length}
                            onClick={() => void sendCatalog(selected)}
                          >
                            Enviar selecionados ({selected.length})
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </span>
                <span className="inbox-catalog">
                  <button
                    type="button"
                    className="inbox-attach"
                    disabled={sending}
                    onClick={() => void toggleQuickReplies()}
                    aria-label="Mensagens rápidas"
                    aria-expanded={quickOpen}
                    title="Mensagens rápidas"
                  >
                    <Zap size={19} />
                  </button>
                  {quickOpen && (
                    <div className="inbox-catalog-menu quick-reply-menu">
                      {quickCreate ? (
                        <>
                      <b>Cadastrar mensagem rápida</b>
                          <QuickReplyForm
                            busy={quickBusy}
                            onSave={createQuickReply}
                            onCancel={() => setQuickCreate(false)}
                          />
                        </>
                      ) : (
                        <>
                      <b>Mensagens rápidas</b>
                          <input
                            className="quick-reply-search"
                            aria-label="Buscar mensagens rápidas"
                            placeholder="Buscar mensagem"
                            value={quickQuery}
                            onChange={(event) =>
                              setQuickQuery(event.target.value)
                            }
                          />
                          {quickReplies
                            .filter((item) =>
                              `${item.title} ${item.body}`
                                .toLocaleLowerCase()
                                .includes(
                                  quickQuery.trim().toLocaleLowerCase(),
                                ),
                            )
                            .map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                className="quick-reply-option"
                                onClick={() => insertQuickReply(item.body)}
                              >
                                <strong>{item.title}</strong>
                                <span>{item.body}</span>
                              </button>
                            ))}
                          {!quickReplies.length && (
                            <p>Nenhuma mensagem cadastrada.</p>
                          )}
                          {quickReplies.length > 0 &&
                            !quickReplies.some((item) =>
                              `${item.title} ${item.body}`
                                .toLocaleLowerCase()
                                .includes(
                                  quickQuery.trim().toLocaleLowerCase(),
                                ),
                            ) && <p>Nenhuma mensagem encontrada.</p>}
                          <button
                            type="button"
                            className="all"
                            onClick={() => setQuickCreate(true)}
                          >
                            + Cadastrar mensagem rápida
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </span>
                {file && (
                  <span className="inbox-file-chip" title={file.name}>
                    <span>{file.name}</span>
                    <button
                      type="button"
                      onClick={() => setFile(null)}
                      aria-label="Remover anexo"
                    >
                      <X size={14} />
                    </button>
                  </span>
                )}
                <textarea
                  key={activeId}
                  ref={composer}
                  name="body"
                  rows={1}
                  onInput={fitComposer}
                  onKeyDown={(event) => {
                    if (
                      event.key !== "Enter" ||
                      event.shiftKey ||
                      event.ctrlKey ||
                      event.altKey ||
                      event.metaKey ||
                      event.nativeEvent.isComposing
                    ) return
                    event.preventDefault()
                    if (!event.repeat && !sending && thread?.windowOpen)
                      event.currentTarget.form?.requestSubmit()
                  }}
                  onPaste={(event) => {
                    if (sending || !thread?.windowOpen) return
                    const pasted = clipboardImage(event.clipboardData.items)
                    if (!pasted) return
                    event.preventDefault()
                    if ("error" in pasted) {
                      setError(pasted.error)
                      return
                    }
                    setFile(pasted.file)
                    setError("")
                  }}
                  placeholder={
                    file
                      ? "Adicione uma legenda (opcional)"
                      : "Digite uma mensagem"
                  }
                  title="Ctrl+V para colar imagem; Enter para enviar; Shift+Enter para nova linha"
                  maxLength={4096}
                  autoComplete="off"
                  aria-label="Mensagem"
                />
                <button
                  className="inbox-send"
                  disabled={sending || !thread?.windowOpen}
                  aria-label="Enviar mensagem"
                  title="Enviar mensagem"
                >
                  <Send size={18} />
                </button>
              </form>
          </>
        ) : (
          <div className="inbox-welcome">
            <span className="inbox-welcome-icon">
              <MessageCircle size={34} />
            </span>
            <h3>Sua caixa de entrada</h3>
            <p>
              Selecione uma conversa para ver as mensagens e continuar o
              atendimento.
            </p>
            <span className="inbox-encryption">
              <Info size={13} /> Atendimento pelo WhatsApp Business
            </span>
          </div>
        )}
      </div>
      </section>
      {contextMenu && (
        <div
          className="inbox-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          {contextMenu.kind === "conversation" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => editLead(contextMenu.id)}
            >
              Qualificar lead / agendar follow-up
            </button>
          )}
          {contextMenu.kind === "conversation" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => void togglePriority(contextMenu.id)}
            >
              {list.find((item) => item.id === contextMenu.id)?.priority === 1
                ? "Remover prioridade"
                : "Dar prioridade"}
            </button>
          )}
          {contextMenu.kind === "conversation" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => void markConversation(contextMenu.id, true)}
            >
              Marcar como lida
            </button>
          )}
          {contextMenu.kind === "conversation" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => void markConversation(contextMenu.id, false)}
            >
              Marcar como não lida
            </button>
          )}
          {contextMenu.kind === "conversation" &&
            list.some(
              (item) => item.id === contextMenu.id && item.humanRequestedAt,
            ) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void clearHumanRequest(contextMenu.id)}
              >
                Remover aviso “Precisa da equipe”
              </button>
            )}
          {isAdmin && (
            <button
              type="button"
              role="menuitem"
              className="destructive"
              onClick={() => void removeItem(contextMenu.kind, contextMenu.id)}
            >
              {contextMenu.kind === "conversation"
                ? "Excluir conversa"
                : "Excluir mensagem"}
            </button>
          )}
        </div>
      )}
      {leadEditor && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !leadSaving)
              setLeadEditor(null)
          }}
        >
          <section
            className="modal wide"
            role="dialog"
            aria-modal="true"
            aria-label="Qualificar lead e agendar follow-up"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="icon-button modal-close"
              aria-label="Fechar"
              disabled={leadSaving}
              onClick={() => setLeadEditor(null)}
            >
              <X size={20} />
            </button>
            <h2>Organizar atendimento</h2>
            <p className="muted">
              {leadEditor.name ?? leadEditor.phone}
              {canUseAi && leadEditor.aiScore !== null
                ? ` · Nota estimada pela IA: ${leadEditor.aiScore}/100`
                : ""}
            </p>
            {canUseAi && leadEditor.aiSummary && (
              <p className="callout-text">{leadEditor.aiSummary}</p>
            )}
            <form className="form" onSubmit={(event) => void saveLead(event)}>
              {leadEditor.leadStatus === "sold" ? (
                <p className="callout-text">Este lead já foi marcado como vendido.</p>
              ) : (
                <label>
                  Qualificação manual
                  <select
                    name="status"
                    defaultValue={leadEditor.leadStatus ?? "new"}
                  >
                    {editableStatuses.map((status) => (
                      <option key={status} value={status}>
                        {statusLabels[status]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Interesse / produto
                <input
                  name="productInterest"
                  defaultValue={leadEditor.productInterest ?? ""}
                  maxLength={160}
                />
              </label>
              <label>
                Próxima ação
                <input
                  name="nextAction"
                  defaultValue={leadEditor.nextAction ?? ""}
                  maxLength={300}
                  placeholder="Ex.: enviar condições e confirmar interesse"
                />
              </label>
              <label>
                Agendar follow-up
                <input
                  name="followUpAt"
                  type="datetime-local"
                  defaultValue={toLocalInput(leadEditor.followUpAt)}
                />
              </label>
              <label>
                Motivo da perda (se aplicável)
                <input
                  name="lossReason"
                  defaultValue={leadEditor.lossReason ?? ""}
                  maxLength={300}
                />
              </label>
              <label>
                Observações internas
                <textarea
                  name="notes"
                  rows={4}
                  defaultValue={leadEditor.leadNotes ?? ""}
                  maxLength={2000}
                />
              </label>
              <p className="callout-text">
                {canUseAi && "A qualificação manual será preservada pela IA. "}Leads quentes ficam
                priorizados no topo das conversas, e o follow-up fica registrado no
                cadastro do lead.
              </p>
              {leadEditorError && (
                <p className="auth-error" role="alert">
                  {leadEditorError}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={leadSaving}
                  onClick={() => setLeadEditor(null)}
                >
                  Cancelar
                </button>
                <button className="button" disabled={leadSaving}>
                  {leadSaving ? "Salvando..." : "Salvar organização"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  )
}
