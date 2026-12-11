import type { WorkflowDefinition, WorkflowNode, WorkflowEdge } from "./workflow-model"

const INACTIVITY_CLOSE_MESSAGE = "Como não tivemos retorno, vou encerrar este atendimento por enquanto. Quando quiser continuar, basta mandar uma nova mensagem."

// Shared examples only: creating a workflow stores an independent tenant-owned copy.
export function createMenuTemplate(goo = false): WorkflowDefinition {
  const option = (id: string, title: string) => ({ id, title })
  const home = option("menu-inicio", "Menu principal")
  const human = option("menu-equipe", "Falar com equipe")
  const models = option("menu-modelos", "Conhecer modelos")
  const payment = option("menu-precos", "Preços e pagamento")
  const finance = option("menu-financiamento", "Financiamento")
  const finish = option("menu-fim", "Encerrar atendimento")
  const main = [models, payment, finance, option("menu-assistencia", "Assistência e garantia"), option("menu-pecas", "Peças e acessórios"), option("menu-duvidas", "Outras dúvidas")]
  const menu = (text: string, rows = [models, payment, finance, human, home, finish]) => ({ text, button: "Ver opções", rows })
  const hours = goo ? " A equipe atende de segunda a sexta, das 9h às 18h30, e sábado, das 9h às 13h. Domingos: fechado. Feriados e horários excepcionais precisam de confirmação." : " A equipe responde durante o horário de atendimento da empresa."
  const routes = [
    { choice: models, kind: "send_message", config: { text: "Estou te enviando nosso catálogo completo. Aguarde o envio dos modelos; depois você poderá escolher como continuar. Estar no catálogo não significa disponibilidade em estoque." } },
    { choice: payment, kind: "send_list", config: menu(goo ? "Você pode pagar à vista ou parcelar em até 21x no cartão, conforme as condições vigentes, o limite disponível e a aprovação da transação. Também temos financiamento Sicredi em até 36x, sujeito à análise e aprovação. Consulte os valores no catálogo; entrada, juros e parcelas precisam de confirmação." : "Consulte os preços no catálogo. Nossa equipe confirma as formas de pagamento, condições de parcelamento e disponibilidade para o produto escolhido.") },
    { choice: finance, kind: "send_list", config: menu(goo ? "O financiamento Sicredi permite até 36 parcelas, sujeito à análise e aprovação. Os critérios iniciais da loja são nome totalmente limpo, nenhuma restrição financeira e bom score. Atender aos critérios não garante aprovação. Qual opção descreve seu caso?" : "As condições de financiamento e os critérios de crédito precisam ser confirmados com nossa equipe. Não há garantia de aprovação.", goo ? [option("menu-simulacao", "Atendo aos critérios"), option("menu-restricao", "Tenho restrição"), models, payment, home] : [human, models, payment, home]) },
    { choice: option("menu-assistencia", "Assistência e garantia"), kind: "send_list", config: menu(goo ? "A garantia informada pela Goo é de 1 ano para motor, controlador e bateria. Para assistência, a equipe precisa avaliar o caso e as condições da garantia. Ao falar com a equipe, informe o modelo e descreva o problema." : "Nossa equipe pode orientar sobre assistência, cobertura e condições de garantia. Tenha em mãos o modelo e a descrição do problema.", [human, home, finish]) },
    { choice: option("menu-pecas", "Peças e acessórios"), kind: "send_list", config: menu(goo ? "Temos peças e acessórios, incluindo capacetes de várias cores. A equipe confirma compatibilidade, preços e disponibilidade. Ao solicitar atendimento, informe o modelo e o item que procura." : "A equipe confirma peças e acessórios compatíveis, preços e disponibilidade. Informe o modelo e o item que procura ao solicitar atendimento.", [human, home, finish]) },
    { choice: option("menu-duvidas", "Outras dúvidas"), kind: "send_list", config: menu("Sobre o que você gostaria de saber?", [option("menu-loja", "Endereço e horários"), option("menu-entrega", "Entrega"), option("menu-morros", "Uso e desempenho"), human, home, finish]) },
    { choice: human, kind: "send_message", config: { text: "Vou direcionar esta conversa para atendimento da equipe. Você pode deixar sua dúvida e o modelo de interesse por aqui." + hours } },
    { choice: option("menu-simulacao", "Atendo aos critérios"), kind: "send_message", config: { text: goo
      ? "Vamos avançar com a equipe para fazer sua simulação. Para que a equipe possa realizar a análise, responda a esta mensagem com os dados abaixo:\n\nNome completo:\nCPF:\nCelular com DDD:\nE-mail:\nCEP:\nData de nascimento:\nRenda:\n\nAssim que um atendente estiver disponível, dará continuidade ao atendimento. A equipe atende de segunda a sexta, das 9h às 18h30, e aos sábados, das 9h às 13h. Aos domingos, não há atendimento. Se você chamou fora desse horário, aguarde até o próximo período de atendimento. Durante o expediente, aguarde a disponibilidade de um atendente. Feriados e horários excepcionais precisam de confirmação. A aprovação e as condições dependem da análise do banco."
      : "Vamos avançar com a equipe para orientar sua simulação. Informe o modelo de interesse. Não envie CPF ou documentos neste chat; a equipe orientará a coleta pelo canal seguro autorizado. A aprovação e as condições dependem da análise do banco." + (goo ? "" : hours) } },
    { choice: option("menu-restricao", "Tenho restrição"), kind: "send_list", config: menu(goo ? "Nas condições oferecidas pela loja, qualquer restrição ativa impede o financiamento. Você pode avaliar pagamento à vista ou cartão em até 21x, conforme as condições vigentes. Outra pessoa só poderá contratar voluntariamente, com sua autorização, nome limpo e bom score, sujeita à análise do banco." : "Você pode consultar outras formas de pagamento com a equipe, sem compromisso e sem promessa de aprovação.", [payment, models, home, finish]) },
    { choice: option("menu-loja", "Endereço e horários"), kind: "send_list", config: menu(goo ? "Goo Elétricos Itajubá: Av. Paulo Chiaradia, 186, São Vicente, Itajubá – MG, CEP 37502-028. Segunda a sexta: 9h às 18h30. Sábado: 9h às 13h. Domingo: fechado. Confirme feriados com a equipe. Site: https://gooeletricositajuba.com.br" : "Fale com nossa equipe para confirmar endereço, horários e como visitar a loja.", [human, models, home, finish]) },
    { choice: option("menu-entrega", "Entrega"), kind: "send_list", config: menu(goo ? "A Goo oferece frete grátis em um raio de até 300 km. Informe a cidade e o modelo de interesse para a equipe confirmar a cobertura, a disponibilidade e o prazo de entrega." : "A equipe confirma a disponibilidade do modelo, as condições de entrega e o prazo para sua cidade. Informe a cidade e o modelo de interesse ao falar com a equipe.", [human, models, home, finish]) },
    { choice: option("menu-morros", "Uso e desempenho"), kind: "send_list", config: menu(goo ? "Nossas scooters sobem morros, respeitando as características técnicas e os limites de cada modelo. Inclinação, carga e condições de uso influenciam o desempenho e a autonomia. Confira as especificações no catálogo ou peça orientação à equipe para sua rotina." : "Confira as especificações do produto no catálogo. Nossa equipe pode orientar a escolha conforme sua necessidade de uso.", [models, human, home, finish]) },
    { choice: finish, kind: "send_message", config: { text: "Atendimento encerrado. 😊 Quando quiser, basta mandar uma nova mensagem para começar de novo.", endAutomationSession: true } },
  ]
  const nodes: WorkflowNode[] = [
    { id: "entrada", type: "trigger", kind: "message_received", config: { automationOnly: true, automationTimeoutMinutes: 30, automationTimeoutMessage: INACTIVITY_CLOSE_MESSAGE, workflowManagesWelcome: true }, position: { x: 620, y: 60 } },
    { id: "primeiro", type: "condition", kind: "first_message", config: {}, position: { x: 620, y: 240 } },
    { id: "boas-vindas", type: "action", kind: "send_list", config: menu(goo ? "Bem-vindo à Goo Elétricos Itajubá! 😊 Tudo bem com você? Escolha uma opção abaixo para iniciar seu atendimento." : "Olá! Boas-vindas! 😊 Escolha uma opção abaixo para iniciar seu atendimento.", main), position: { x: 140, y: 420 } },
    { id: "menu-principal", type: "action", kind: "send_list", config: menu("Escolha uma das opções abaixo para continuar. Este atendimento é automatizado por menus; para uma dúvida específica, escolha Falar com equipe.", [...main, human, finish]), position: { x: 620, y: 3100 } },
    { id: "catalogo", type: "action", kind: "send_catalog", config: { customLabel: "Enviar catálogo completo" }, position: { x: 1590, y: 420 } },
    { id: "apos-catalogo", type: "action", kind: "send_list", config: { ...menu("Qual é o próximo passo? Veja as condições de pagamento, conheça o financiamento ou fale com nossa equipe para escolher seu modelo.", [payment, finance, human, home, finish]), customLabel: "Após o catálogo completo" }, position: { x: 2000, y: 420 } },
    { id: "equipe", type: "action", kind: "assign_to_human", config: { pauseAI: true, customLabel: "Pausar automação e solicitar equipe" }, position: { x: 1590, y: 1850 } },
    ...routes.flatMap((route, i): WorkflowNode[] => [
      { id: `escolha-${i}`, type: "condition", kind: "menu_choice", config: { choice: route.choice.id, customLabel: route.choice.title }, position: { x: 620, y: 420 + i * 200 } },
      { id: `resposta-${i}`, type: "action", kind: route.kind, config: { ...route.config, customLabel: route.choice.title }, position: { x: 1120, y: 420 + i * 200 } },
    ]),
  ]
  const edge = (source: string, target: string, sourceHandle?: "true" | "false"): WorkflowEdge => ({ id: `${source}-${target}`, source, target, ...(sourceHandle ? { sourceHandle } : {}) })
  const edges = [edge("entrada", "primeiro"), edge("primeiro", "boas-vindas", "true"), edge("primeiro", "escolha-0", "false"),
    ...routes.flatMap((_, i) => [edge(`escolha-${i}`, `resposta-${i}`, "true"), edge(`escolha-${i}`, i === routes.length - 1 ? "menu-principal" : `escolha-${i+1}`, "false")]),
    edge("resposta-0", "catalogo"), edge("catalogo", "apos-catalogo"), edge("resposta-6", "equipe"), edge("resposta-7", "equipe")]
  return { nodes, edges }
}
