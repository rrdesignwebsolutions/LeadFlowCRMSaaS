export type WorkflowNodeType = "trigger" | "condition" | "action"
export type WorkflowNode = {
  id: string
  type: WorkflowNodeType
  kind: string
  config: Record<string, unknown>
  position?: { x: number; y: number }
}
export type WorkflowEdge = {
  id: string
  source: string
  target: string
  sourceHandle?: "true" | "false"
}
export type WorkflowDefinition = {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

const kinds: Record<WorkflowNodeType, Set<string>> = {
  trigger: new Set(["message_received", "message_contains", "button_reply"]),
  condition: new Set([
    "message_contains",
    "lead_status",
    "is_priority",
    "human_requested",
    "has_follow_up",
    "first_message",
    "menu_choice",
  ]),
  action: new Set([
    "send_message",
    "private_note",
    "update_lead",
    "set_priority",
    "assign_to_human",
    "reply_with_ai",
    "stop",
    "send_list",
    "send_catalog",
  ]),
}

const leadStatuses = new Set([
  "new",
  "not_contacted",
  "in_service",
  "hot",
  "qualified",
  "negotiating",
  "follow_up",
  "cold",
  "lost",
  "sold",
])

export function validateWorkflowDefinition(
  value: unknown,
): { definition?: WorkflowDefinition; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { error: "O fluxo precisa ser um objeto válido." }
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges))
    return { error: "O fluxo precisa conter nós e conexões." }
  if (raw.nodes.length < 1 || raw.nodes.length > 40 || raw.edges.length > 80)
    return { error: "O fluxo deve ter até 40 nós e 80 conexões." }

  const nodes: WorkflowNode[] = []
  const ids = new Set<string>()
  for (const rawNode of raw.nodes) {
    if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode))
      return { error: "Há um nó inválido no fluxo." }
    const node = rawNode as Record<string, unknown>
    const id = typeof node.id === "string" ? node.id : ""
    const type = node.type as WorkflowNodeType
    const kind = typeof node.kind === "string" ? node.kind : ""
    const config =
      node.config && typeof node.config === "object" && !Array.isArray(node.config)
        ? (node.config as Record<string, unknown>)
        : {}
    if (!/^[\w-]{1,60}$/.test(id) || ids.has(id))
      return { error: "Os identificadores dos nós devem ser únicos e válidos." }
    if (!kinds[type] || !kinds[type].has(kind))
      return { error: `Tipo de nó não suportado: ${kind || "desconhecido"}.` }
    if (JSON.stringify(config).length > 5000)
      return { error: "A configuração de um nó excede o limite permitido." }
    if (type === "action" && kind === "send_list") {
      const rows = config.rows
      if (typeof config.text !== "string" || !config.text.trim() || config.text.length > 1024 ||
          typeof config.button !== "string" || !config.button.trim() || config.button.length > 20 ||
          !Array.isArray(rows) || rows.length < 1 || rows.length > 10)
        return { error: "Configure o texto, o botão e até 10 opções do menu." }
      const rowIds = new Set<string>()
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row))
          return { error: "Opção de menu inválida." }
        const option = row as Record<string, unknown>
        if (typeof option.id !== "string" || !/^[\w-]{1,60}$/.test(option.id) ||
            rowIds.has(option.id) || typeof option.title !== "string" ||
            !option.title.trim() || option.title.length > 24)
          return { error: "As opções do menu precisam ter IDs únicos e títulos de até 24 caracteres." }
        rowIds.add(option.id)
      }
    }
    if (type === "condition" && kind === "menu_choice" &&
        (typeof config.choice !== "string" || !/^[\w-]{1,60}$/.test(config.choice)))
      return { error: "Escolha um identificador válido para a opção do menu." }
    if (type === "action" && kind === "reply_with_ai" &&
        config.skipSimpleGreeting !== undefined && typeof config.skipSimpleGreeting !== "boolean")
      return { error: "A opção para ignorar saudações simples deve ser verdadeira ou falsa." }
    if (type === "action" && kind === "update_lead") {
      if (
        config.status !== undefined &&
        (typeof config.status !== "string" || !leadStatuses.has(config.status))
      )
        return { error: "O fluxo contém um status de lead inválido." }
      if (
        config.followUpDays !== undefined &&
        (typeof config.followUpDays !== "number" ||
          !Number.isInteger(config.followUpDays) ||
          config.followUpDays < 0 ||
          config.followUpDays > 365)
      )
        return { error: "O prazo de follow-up deve estar entre 0 e 365 dias." }
    }
    if (
      type === "action" &&
      (kind === "send_message" || kind === "private_note") &&
      (typeof config.text !== "string" ||
        config.text.trim().length === 0 ||
        config.text.length > (kind === "send_message" ? 4096 : 2000))
    )
      return { error: "Preencha o texto da ação dentro do limite permitido." }
    if (
      type === "condition" &&
      kind === "lead_status" &&
      (typeof config.status !== "string" || !leadStatuses.has(config.status))
    )
      return { error: "Escolha um status de lead válido para a condição." }
    ids.add(id)
    nodes.push({
      id,
      type,
      kind,
      config,
      ...(node.position &&
      typeof node.position === "object" &&
      Number.isFinite((node.position as Record<string, unknown>).x) &&
      Number.isFinite((node.position as Record<string, unknown>).y)
        ? {
            position: {
              x: Number((node.position as Record<string, unknown>).x),
              y: Number((node.position as Record<string, unknown>).y),
            },
          }
        : {}),
    })
  }

  const triggers = nodes.filter((node) => node.type === "trigger")
  if (triggers.length !== 1)
    return { error: "Cada fluxo precisa ter exatamente um gatilho." }
  if (triggers[0]!.config.workflowManagesWelcome !== undefined &&
      typeof triggers[0]!.config.workflowManagesWelcome !== "boolean")
    return { error: "A configuração de saudação do fluxo deve ser verdadeira ou falsa." }
  if (triggers[0]!.config.catalogModelMenu !== undefined &&
      typeof triggers[0]!.config.catalogModelMenu !== "boolean")
    return { error: "A configuração do menu de modelos deve ser verdadeira ou falsa." }
  if (triggers[0]!.config.workflowManagesWelcome === true &&
      (triggers[0]!.kind !== "message_received" ||
        !nodes.some((node) => node.type === "action" && node.kind === "send_list") ||
        !nodes.some((node) => node.type === "condition" && node.kind === "first_message")))
    return { error: "Para substituir a saudação inicial, use o gatilho de mensagem, a condição de primeiro contato e uma ação de menu." }
  if (triggers[0]!.config.automationOnly !== undefined && typeof triggers[0]!.config.automationOnly !== "boolean")
    return { error: "O modo sem IA deve ser verdadeiro ou falso." }
  if (triggers[0]!.config.automationOnly === true &&
      (triggers[0]!.kind !== "message_received" || nodes.some(node => node.kind === "reply_with_ai")))
    return { error: "O atendimento sem IA exige o gatilho de mensagem e não permite ações de IA." }
  const timeoutMinutes = triggers[0]!.config.automationTimeoutMinutes
  if (timeoutMinutes !== undefined &&
      (typeof timeoutMinutes !== "number" || !Number.isInteger(timeoutMinutes) ||
        timeoutMinutes < 1 || timeoutMinutes > 10080))
    return { error: "O prazo de inatividade deve ser um número inteiro entre 1 minuto e 7 dias, somente no atendimento sem IA." }
  const timeoutMessage = triggers[0]!.config.automationTimeoutMessage
  if (timeoutMessage !== undefined &&
      (typeof timeoutMessage !== "string" || !timeoutMessage.trim() ||
        timeoutMessage.length > 4096))
    return { error: "A mensagem de encerramento deve ter até 4096 caracteres e pertencer a um atendimento sem IA." }
  for (const node of nodes) {
    if (node.config.endAutomationSession !== undefined &&
        (node.type !== "action" || node.kind !== "send_message" ||
          node.config.endAutomationSession !== true))
      return { error: "Somente uma ação de envio de mensagem pode encerrar a sessão automatizada." }
  }
  const edges: WorkflowEdge[] = []
  const edgeIds = new Set<string>()
  for (const rawEdge of raw.edges) {
    if (!rawEdge || typeof rawEdge !== "object" || Array.isArray(rawEdge))
      return { error: "Há uma conexão inválida no fluxo." }
    const edge = rawEdge as Record<string, unknown>
    const id = typeof edge.id === "string" ? edge.id : ""
    const source = typeof edge.source === "string" ? edge.source : ""
    const target = typeof edge.target === "string" ? edge.target : ""
    const sourceHandle = edge.sourceHandle
    if (
      !/^[\w-]{1,60}$/.test(id) ||
      edgeIds.has(id) ||
      !ids.has(source) ||
      !ids.has(target) ||
      source === target ||
      (sourceHandle !== undefined &&
        sourceHandle !== "true" &&
        sourceHandle !== "false")
    )
      return { error: "Há uma conexão inválida ou duplicada no fluxo." }
    edgeIds.add(id)
    edges.push({
      id,
      source,
      target,
      ...(sourceHandle === "true" || sourceHandle === "false" ? { sourceHandle } : {}),
    })
  }

  const outgoing = new Map<string, WorkflowEdge[]>()
  for (const edge of edges)
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge])
  if (nodes.some((node) =>
    node.config.endAutomationSession === true && (outgoing.get(node.id)?.length ?? 0) > 0,
  ))
    return { error: "A mensagem que encerra o atendimento precisa ser a última etapa do fluxo." }
  for (const node of nodes) {
    if (node.type !== "condition") continue
    const handles = new Set(
      (outgoing.get(node.id) ?? []).map((edge) => edge.sourceHandle),
    )
    if (!handles.has("true") || !handles.has("false"))
      return { error: "Cada condição precisa ter caminhos verdadeiro e falso." }
  }

  if (triggers[0]!.config.automationOnly === true) {
    for (const catalog of nodes.filter(node => node.kind === "send_catalog")) {
      const following = outgoing.get(catalog.id) ?? []
      const menu = nodes.find(node => node.id === following[0]?.target)
      if (following.length !== 1 || menu?.kind !== "send_list" || (outgoing.get(menu.id)?.length ?? 0) > 0)
        return { error: "No modo sem IA, conecte o catálogo a um menu final. Ele será enviado após o catálogo completo." }
    }
  }
  const root = triggers[0]!
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (nodeId: string): boolean => {
    if (visiting.has(nodeId)) return false
    if (visited.has(nodeId)) return true
    visiting.add(nodeId)
    for (const edge of outgoing.get(nodeId) ?? [])
      if (!visit(edge.target)) return false
    visiting.delete(nodeId)
    visited.add(nodeId)
    return true
  }
  if (!visit(root.id)) return { error: "O fluxo não pode conter ciclos." }
  if (visited.size !== nodes.length)
    return { error: "Todos os nós precisam estar conectados ao gatilho." }

  const definition = { nodes, edges }
  if (JSON.stringify(definition).length > 32000)
    return { error: "O fluxo excede o tamanho máximo permitido." }
  return { definition }
}

export const DEFAULT_WORKFLOW: WorkflowDefinition = {
  nodes: [
    {
      id: "trigger-message",
      type: "trigger",
      kind: "message_received",
      config: {},
      position: { x: 560, y: 100 },
    },
    {
      id: "vip-condition",
      type: "condition",
      kind: "is_priority",
      config: {},
      position: { x: 560, y: 285 },
    },
    {
      id: "vip-note",
      type: "action",
      kind: "private_note",
      config: {
        text: "⭐ Lead VIP detectado! Priorize esta conversa e faça o atendimento pessoalmente.",
      },
      position: { x: 220, y: 520 },
    },
    {
      id: "standard-ai",
      type: "action",
      kind: "reply_with_ai",
      config: {},
      position: { x: 900, y: 520 },
    },
  ],
  edges: [
    { id: "edge-trigger-condition", source: "trigger-message", target: "vip-condition" },
    {
      id: "edge-vip-note",
      source: "vip-condition",
      target: "vip-note",
      sourceHandle: "true",
    },
    {
      id: "edge-standard-ai",
      source: "vip-condition",
      target: "standard-ai",
      sourceHandle: "false",
    },
  ],
}

const gooChoices = [
  { id: "goo-modelos", title: "Conhecer modelos", label: "Modelos e catálogo" },
  { id: "goo-precos", title: "Preços e pagamento", label: "Preços e pagamento" },
  { id: "goo-financiamento", title: "Financiamento", label: "Financiamento" },
  { id: "goo-assistencia", title: "Assistência e garantia", label: "Assistência e garantia" },
  { id: "goo-pecas", title: "Peças e acessórios", label: "Peças e acessórios" },
  { id: "goo-duvidas", title: "Outras dúvidas", label: "Outras dúvidas" },
  { id: "goo-equipe", title: "Falar com equipe", label: "Pedido de atendimento humano" },
] as const

export const GOO_THEO_WORKFLOW: WorkflowDefinition = {
  nodes: [
    { id: "entrada", type: "trigger", kind: "message_received", config: { workflowManagesWelcome: true }, position: { x: 620, y: 80 } },
    { id: "primeiro-contato", type: "condition", kind: "first_message", config: { customLabel: "Primeiro contato?" }, position: { x: 620, y: 260 } },
    { id: "menu-inicial", type: "action", kind: "send_list", config: {
      customLabel: "Saudação e menu",
      text: "Olá! Sou Theo, assistente virtual da GoO Elétricos. 😊 Como posso ajudar? Escolha uma opção ou escreva sua dúvida.",
      button: "Ver opções",
      rows: gooChoices.filter(({ id }) => id !== "goo-equipe").map(({ id, title }) => ({ id, title })),
    }, position: { x: 200, y: 460 } },
    { id: "resposta-inicial", type: "action", kind: "reply_with_ai", config: { customLabel: "Theo: responder a primeira mensagem", continueAfterSend: true, skipSimpleGreeting: true }, position: { x: 200, y: 650 } },
    ...gooChoices.map((choice, index): WorkflowNode => ({
      id: `condicao-${index}`, type: "condition", kind: "menu_choice",
      config: { choice: choice.id, customLabel: choice.label },
      position: { x: 900, y: 460 + index * 190 },
    })),
    ...gooChoices.slice(0, -1).map((choice, index): WorkflowNode => ({
      id: `resposta-${index}`, type: "action",
      kind: index === 0 ? "send_catalog" : index === 1 ? "send_message" : "reply_with_ai",
      config: index === 1
        ? {
            customLabel: "Informar pagamento e catálogo",
            text: "Aceitamos pagamento à vista por Pix ou dinheiro e cartão de crédito em até 21 vezes, conforme as condições de cada modelo. Também oferecemos financiamento pela Sicredi em até 36 parcelas, sujeito à análise e aprovação. Vou enviar o catálogo completo para você analisar. Se tiver dúvidas sobre os modelos, preços ou pagamentos, estou à disposição!",
          }
        : { customLabel: index === 0 ? "Enviar catálogo completo" : `Theo: ${choice.label}` },
      position: { x: 1450, y: 460 + index * 190 },
    })),
    { id: "aviso-catalogo", type: "action", kind: "send_message", config: { text: "Vou enviar o catálogo completo para você conhecer os modelos. Se tiver alguma dúvida, estou à disposição!", customLabel: "Avisar envio do catálogo" }, position: { x: 1200, y: 460 } },
    { id: "catalogo-precos", type: "action", kind: "send_catalog", config: { customLabel: "Enviar catálogo completo" }, position: { x: 1750, y: 650 } },
    { id: "aviso-humano", type: "action", kind: "send_message", config: { text: "Entendi! Vou avisar a equipe para ajudar você.", customLabel: "Confirmar solicitação" }, position: { x: 1950, y: 1600 } },
    { id: "atendimento-humano", type: "action", kind: "assign_to_human", config: { customLabel: "Solicitar equipe", pauseAI: true }, position: { x: 2300, y: 1600 } },
    { id: "texto-livre", type: "action", kind: "reply_with_ai", config: { customLabel: "Theo: dúvidas em texto livre" }, position: { x: 900, y: 1790 } },
  ],
  edges: [
    { id: "entrada-primeiro", source: "entrada", target: "primeiro-contato" },
    { id: "primeiro-menu", source: "primeiro-contato", target: "menu-inicial", sourceHandle: "true" },
    { id: "menu-resposta-inicial", source: "menu-inicial", target: "resposta-inicial" },
    { id: "primeiro-opcoes", source: "primeiro-contato", target: "condicao-0", sourceHandle: "false" },
    ...gooChoices.flatMap((_, index): WorkflowEdge[] => [
      { id: `sim-${index}`, source: `condicao-${index}`, target: index === 6 ? "aviso-humano" : index === 0 ? "aviso-catalogo" : `resposta-${index}`, sourceHandle: "true" },
      { id: `nao-${index}`, source: `condicao-${index}`, target: index === 6 ? "texto-livre" : `condicao-${index + 1}`, sourceHandle: "false" },
    ]),
    { id: "humano-aviso", source: "aviso-humano", target: "atendimento-humano" },
    { id: "aviso-enviar", source: "aviso-catalogo", target: "resposta-0" },
    { id: "precos-enviar", source: "resposta-1", target: "catalogo-precos" },
  ],
}
