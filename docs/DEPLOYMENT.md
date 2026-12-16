# Implantação e integrações externas

## Cloudflare

1. Instale dependências com `pnpm install`.
2. Autentique o Wrangler e crie o banco: `pnpm wrangler d1 create av-flow-crm-db`.
3. Copie o `database_id` retornado para `wrangler.toml`.
4. Aplique: `pnpm db:migrate:remote`.
5. Cadastre segredos: `pnpm wrangler secret put SESSION_SECRET`, `META_APP_SECRET`, `META_VERIFY_TOKEN` e `ENCRYPTION_KEY`.
6. Configure o domínio customizado `avflowcrm.com.br` e confirme HTTPS, cookies, CSP e logs sem payloads sensíveis.
7. Confirme `APP_ORIGIN = "https://avflowcrm.com.br"`, execute `pnpm build` e `pnpm cf:deploy`. A origem também é usada na validação de requisições e nos links enviados por e-mail e ao checkout; após o deploy, acesse o app pelo domínio configurado, não pelo endereço antigo `workers.dev`.

Para desenvolvimento, copie `.dev.vars.example` para `.dev.vars` (arquivo ignorado) e use valores locais. Nunca commite segredos.

## Gmail e chat do site

1. Aplique as migrações `0029_webchat.sql` e `0030_gmail.sql` antes de publicar o Worker atualizado.
2. No Google Cloud, habilite a Gmail API, configure a tela de consentimento OAuth e cadastre `https://avflowcrm.com.br/api/gmail/callback` como URI de redirecionamento autorizada. Os escopos usados são `gmail.readonly` e `gmail.send`; contas de produção podem exigir verificação do app OAuth pelo Google.
3. Configure `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` como secrets do Worker e mantenha `GOOGLE_REDIRECT_URI` alinhada à URI cadastrada no Google Cloud. `ENCRYPTION_KEY` é obrigatória para criptografar access/refresh tokens. Não há validação de envio nem conexão real até concluir OAuth com uma conta configurada.
4. Administradores/gerentes conectam uma conta Gmail por empresa. A sincronização inicial importa a caixa de entrada paginada; novas mensagens são consultadas pelo Gmail History a cada cinco minutos. Respostas são enviadas pela Gmail API. O status aceito pela API não equivale a confirmação de entrega ao destinatário.
5. Para o chat do site, ative o widget, adicione os domínios HTTPS autorizados e instale o script gerado no site. A allowlist é verificada no servidor e no CORS; não use curingas. O código de instalação só fica validado após uma conversa de teste chegar ao AV Flow.

Mensagens rápidas compartilhadas exigem a migração `0019_quick_replies.sql` antes do deploy. Todos os membros ativos da empresa podem criar, editar, excluir e inserir essas mensagens no campo de texto das conversas; a seleção não envia automaticamente.

O processamento de áudio e imagem pela IA exige `0020_ai_media_processing.sql`. Ele fica desativado por padrão em cada organização e só transmite mídias recebidas à OpenAI quando um administrador ou gerente ativa a opção nas configurações do assistente. Áudios usam `OPENAI_TRANSCRIPTION_MODEL` (padrão `gpt-4o-mini-transcribe`); imagens usam `OPENAI_VISION_MODEL`, depois `OPENAI_MODEL` ou o modelo padrão, que precisa aceitar imagens. O processamento pode gerar custos de API.

A migração `0021_message_error_detail.sql` adiciona detalhes de erros da API da Meta às mensagens da caixa de entrada. Aplique as migrações pendentes antes de publicar o Worker.

A migração aditiva `0022_whatsapp_reliability.sql` registra origem, disponibilidade de conteúdo, referências de anúncios e chaves de idempotência, além de criar a fila D1 de respostas do Theo. Aplique-a antes de publicar o Worker. O cron de um minuto em `wrangler.toml` recupera jobs pendentes; confira os totais e falhas em **Configurações > WhatsApp**.

A migração aditiva `0023_ai_conversation_state.sql` separa o estado da IA (`IA_ATIVA`/`HUMANO`) e do catálogo (`PENDENTE`/`ENVIANDO`/`ENVIADO`/`FALHOU`). Aplique-a antes de publicar o Worker. Mensagens antigas sem job são recuperadas pelo cron somente quando têm conteúdo processável, ainda estão dentro da janela de atendimento e não possuem resposta anterior registrada.

Na caixa de entrada, marcar uma conversa ou todas como lidas altera o contador compartilhado no CRM, sem remover avisos da equipe ou enviar confirmação de leitura à Meta. A ação em massa abrange todas as conversas da empresa, independentemente dos filtros e do limite da lista.

A migração `0032_catalog_card_total.sql` adiciona o valor total opcional no cartão aos produtos. Preencha o total manualmente; ele não é calculado a partir das parcelas e é informado no catálogo e à IA quando cadastrado.

A migração `0033_catalog_card_interest.sql` acrescenta a condição opcional das parcelas no cartão. O cadastro permite marcar sem juros ou com pequena taxa da máquina; produtos existentes permanecem sem condição informada até serem editados. A condição escolhida aparece no catálogo e nas consultas da IA.

A migração `0034_ai_recommended_product_photo.sql` adiciona uma opção desativada por padrão nas configurações da IA. Ao ativá-la, a IA pode indicar um modelo aprovado e autorizado para envio automático da foto principal com dados do produto. Se a foto não puder ser enviada, o cliente é avisado e a equipe é solicitada.

A migração `0035_catalog_product_video.sql` permite cadastrar um vídeo por produto no catálogo. O navegador prepara o arquivo no aparelho em MP4 H.264/AAC, convertendo-o e reduzindo-o quando necessário para até 16 MB antes do envio. A conversão depende dos codecs e recursos disponíveis no navegador; arquivos incompatíveis ou longos demais geram aviso, e a tela precisa permanecer aberta até terminar. O cadastro no servidor valida o contêiner, mas não verifica os codecs. Para produtos aprovados e autorizados, a IA identifica o modelo específico e enfileira o vídeo cadastrado uma vez por conversa; um pedido explícito de vídeo permite novo envio. O processamento ocorre no cron de um minuto, sem garantia de entrega: falhas ou resultados incertos ficam em `needs_review` e não são reenviados automaticamente. A identificação depende da IA e modelos ambíguos não são enviados. Teste os arquivos com um número próprio antes de usá-los com clientes.

A migração `0040_catalog_model_menu.sql` permite ativar, no gatilho de um fluxo publicado, o menu de modelos ao final do catálogo automático da IA. Ele usa os produtos aprovados e autorizados do envio, dividindo-os em listas de até 10 opções; a pessoa também pode digitar o nome. As escolhas retornam ao Theo como nome do modelo. Falhas e envios sem confirmação ficam registrados no job e não são repetidos quando o resultado é incerto.

No editor de fluxos, o menu aparece como etapa automática integrada aos blocos de catálogo quando a opção está ativada no gatilho do rascunho. Ao selecionar um bloco de catálogo, o painel mostra a configuração e os modelos atualmente disponíveis; o envio usa os modelos registrados quando o catálogo é enfileirado. A simulação não envia mensagens, e outras etapas do fluxo não esperam a conclusão da fila do catálogo.

A migração `0041_commercial_attribution.sql` adiciona origem inicial do lead, origem da venda, vendedor e modelo às vendas, investimento diário manual por plataforma e meta mensal da loja. Vendas antigas permanecem com origem e vendedor desconhecidos; não são atribuídas automaticamente a campanhas. A origem Meta Ads é identificada automaticamente quando o primeiro contato recebido pelo WhatsApp cria o lead e contém uma referência de anúncio da Meta; outras origens podem ser informadas manualmente. Cada venda guarda sua origem, inclusive novas vendas para clientes recorrentes, sem alterar a origem inicial conhecida do lead.

A migração `0054_commercial_unit_goals.sql` registra a quantidade de unidades em cada venda e permite manter, para cada mês, metas de faturamento e de unidades vendidas de forma independente. Vendas anteriores à migração contam como uma unidade cada. Ao registrar uma venda, informe a quantidade correspondente; a visão comercial soma essas quantidades para acompanhar a meta mensal. As metas exibidas usam o mês inicial do filtro e não são alteradas pelos demais filtros.

Na visão comercial, o ROAS divide a receita das vendas classificadas como Meta Ads ou Google Ads pelo investimento manual lançado no período; o custo por venda paga divide o mesmo investimento pela quantidade dessas vendas. Os valores não são sincronizados com plataformas nem comprovam o desempenho de uma campanha específica. Lançamentos ausentes ou incompletos não são estimados, portanto a equipe deve registrar todo o investimento correspondente; filtros por vendedor ou modelo não calculam ROAS ou custo porque o investimento não é distribuído entre eles.

A migração `0036_ai_conversation_followup.sql` adiciona a retomada opcional, desativada por padrão em cada empresa. Ao ativá-la nas configurações da IA, somente novas interações são elegíveis: após pelo menos 15 minutos sem atividade, a IA avalia o contexto e pode enviar uma mensagem, uma vez por pausa e no máximo três por conversa. Não ocorre em conversas encerradas, atribuídas à equipe, com pedido de atendimento humano ou fora da janela de 24 horas. A IA deve respeitar pedidos para não receber contato; revise os requisitos de consentimento e os custos da API antes de ativar. O cron roda a cada minuto e falhas ou resultados incertos exigem revisão, sem reenvio automático. Não há garantia de entrega nem de que a IA considere toda pausa apropriada; valide com número próprio.

Com `0038_followup_sequence.sql`, cada empresa pode opcionalmente usar até quatro retomadas por pausa: a primeira após 15 minutos, as duas seguintes com pelo menos 30 minutos entre envios e a última após 23 horas da última mensagem do cliente, também com intervalo mínimo de 30 minutos. A opção de incluir conversas existentes pode iniciar mensagens em atendimentos anteriores à ativação; revise consentimento e público antes de habilitá-la. Resposta do cliente, pedido de não contato, recusa da IA, atendimento humano, falha ou janela expirada interrompem a sequência; tentativas antigas já registradas são consideradas.

Com `0039_private_financing_handoff.sql`, a transferência de financiamento é opcional por empresa. Quando a IA identifica o pedido, o CRM registra aviso para a equipe e pausa a IA antes de pedir os dados ao cliente no WhatsApp. A conversa fica permanentemente impedida de retornar à IA e é excluída de classificação, retomadas e aprendizado; atendentes ainda podem acessá-la no CRM. O aviso é registrado no CRM e o e-mail depende da configuração de notificações. Os dados continuam transitando e armazenados nos serviços do WhatsApp/Meta e do CRM: controle acessos e retenção conforme a política da empresa. A proteção começa na transferência; dados enviados espontaneamente antes dela podem já ter sido processados pela IA. Falha no envio mantém a pausa e exige acompanhamento humano.

## Assinaturas recorrentes — Asaas

O Worker usa `ASAAS_ENVIRONMENT` (`sandbox` ou `production`) para selecionar a API e o checkout correspondentes. Cadastre `ASAAS_API_KEY` e `ASAAS_WEBHOOK_TOKEN` como secrets no Worker; o token do webhook deve ter pelo menos 32 caracteres. Nunca use a chave de produção no Sandbox ou vice-versa. `ASAAS_ACCOUNT_CHECKOUT_ENABLED` e `ASAAS_PUBLIC_CHECKOUT_ENABLED` permanecem desligadas em `wrangler.toml` até a preparação e homologação da produção.

Para homologar, configure secrets de Sandbox exclusivamente no Worker definido por `wrangler.asaas-sandbox.toml`, aplique as migrações pendentes no D1 de homologação e configure o webhook em **Planos**. A migração `0053_asaas_lifecycle.sql` mantém o histórico de assinaturas e pagamentos após cancelamentos e deve ser aplicada antes de publicar o Worker atualizado. Teste checkout, renovação, atraso, cancelamento, estorno e chargeback usando os recursos oficiais de teste do Asaas. Um webhook recebido não substitui a consulta de confirmação ao Asaas; em estados incertos, reconcilie antes de repetir cancelamentos ou estornos.

Antes de habilitar produção, configure credenciais de produção separadas, aplique e confira todas as migrações pendentes no D1 de produção, configure o webhook de produção e valide os eventos com a conta Asaas. Se houver cobranças recorrentes em outro provedor, planeje sua migração ou cancelamento para evitar cobranças duplicadas ou interrupção. Não habilite as flags nem publique a configuração de produção enquanto qualquer uma dessas etapas estiver pendente.

### Homologação Asaas

`wrangler.asaas-sandbox.toml` aponta para um Worker, banco D1 e assets isolados da produção. Esse Worker serve o app completo de homologação e a API de webhook; as flags de checkout Asaas estão habilitadas somente nele. `ASAAS_API_KEY`, `ASAAS_WEBHOOK_TOKEN` e `SESSION_SECRET` são secrets do Worker e não devem ser impressos, copiados para o navegador ou reutilizados em produção.

As migrações `0046`–`0053` foram aplicadas aos bancos D1 de Sandbox e produção. Os secrets de produção `ASAAS_API_KEY` e `ASAAS_WEBHOOK_TOKEN` foram cadastrados, mas a chave e o webhook de produção ainda precisam ser validados. A migração `0053` adiciona o histórico de cobranças usado pelo ciclo de vida atualizado. O checkout público cria uma ordem antes de chamar o Asaas, mantém o token de acesso como hash no banco e só libera o cadastro após consultar e conciliar assinatura e pagamento. O cadastro vincula empresa, usuário, assinatura e pagamento em transação; contas existentes podem reivindicar uma ordem paga sem criar outra empresa.

O webhook do Asaas foi configurado pela tela **Planos**. Eventos são autenticados, persistidos sem dados de cartão e processados pela conciliação; a confirmação de pagamento também é verificada no Asaas antes de liberar o cadastro. A atualização de plano preserva a periodicidade, aplica os novos recursos imediatamente e muda o preço das próximas cobranças, sem atualizar faturas já emitidas (`updatePendingPayments=false`). O histórico de alterações fica em `asaas_plan_changes`.

Depois de publicar uma versão que altera os eventos do webhook, entre como administrador em **Planos** no Sandbox e clique em **Configurar webhook do Sandbox** para atualizar a inscrição de eventos na conta Asaas.

Homologação anterior no checkout hospedado do Sandbox confirmou uma compra Pro mensal de R$ 219,00 com cartão oficial de teste, cadastro da empresa/usuário e alteração Pro → Scale (R$ 359,00) → Pro (R$ 219,00), sem cobrança imediata. Essa homologação validou apenas aqueles fluxos na versão implantada naquela ocasião. A produção permanece desabilitada no `wrangler.toml`; não a habilite até cumprir todas as etapas acima.

Em 14/12/2026, o webhook do Sandbox foi atualizado e a assinatura fictícia usada na homologação anterior foi cancelada no painel Asaas; os eventos de cancelamento da assinatura e exclusão da cobrança pendente foram processados pelo CRM. Um estorno integral da cobrança paga de teste, solicitado no painel após o cancelamento, também gerou `PAYMENT_REFUNDED` processado, e o pagamento foi marcado como não pago. Ainda faltam testes reais de renovação, atraso e chargeback, além do teste de cancelamento e solicitação de estorno pelas ações do próprio CRM.

Uma nova cobrança Pro de teste teve o vencimento forçado no Sandbox. O painel Asaas mostrou que a simulação alterou o vencimento de 22/12/2026 para 11/12/2026, anterior à data inicial registrada no CRM. Após a correção publicada no Sandbox e a confirmação do pagamento de teste, os eventos `PAYMENT_OVERDUE` e `PAYMENT_CONFIRMED` foram processados; o estado vencido ainda não foi validado isoladamente antes do pagamento.

Na mesma cobrança, um chargeback foi iniciado no Sandbox: `PAYMENT_CHARGEBACK_REQUESTED` foi recebido e processado, e a cobrança foi registrada como `CHARGEBACK_REQUESTED`, não paga. A organização de teste ainda tinha período gratuito válido, portanto o bloqueio de acesso após seu término não foi homologado nesse cenário. A renovação real no Sandbox e o webhook de produção continuam pendentes de validação.

Em 14/12/2026, a assinatura mensal Pro de teste mostrava a próxima cobrança para 22/01/2027; a geração antecipada não foi confirmada e o D1 de homologação ainda não registrava essa cobrança para a assinatura ativa. A renovação permanece pendente. No painel de produção, a chave de API cadastrada aparecia habilitada, mas isso não comprova que o secret do Worker corresponde a ela. A lista de webhooks de produção estava vazia; em 14/12/2026 o `ASAAS_WEBHOOK_TOKEN` de produção foi rotacionado e o webhook "AV Flow CRM - Produção" foi cadastrado e ativado no painel Asaas (`https://avflowcrm.com.br/api/billing/webhook/asaas`, API v3, envio sequencial, os 21 eventos usados pela conciliação). O endpoint rejeitou token inválido (401) e aceitou o token correto. Ainda não houve evento real em produção; a contratação foi habilitada em produção em 14/12/2026; acompanhe a primeira cobrança real nos Logs de Webhooks.

## Planos e teste

Execute as migrações antes de publicar o Worker. A migração `0045_plan_entitlements.sql` adiciona a opção de limitar um teste ao plano escolhido. Testes normais de 7 dias têm todos os recursos e até 5 usuários. No Essencial, ficam disponíveis CRM e relatórios; no Pro, acrescentam-se catálogo, atendimento humano via WhatsApp e classificação silenciosa de leads por IA (sem respostas automáticas); no Scale, também chat do site, e-mail, assistente de IA e fluxos. Essencial e Pro permitem 3 usuários ativos, Scale permite 5. Acima do limite, o administrador precisa desativar membros antes de retomar o uso.

Para restringir um teste específico, confirme primeiro a identidade e o ID único da empresa; em seguida atualize exclusivamente sua assinatura com `plan='pro'` e `trial_plan_restricted=1`, somente se ainda estiver em teste. Não altere `period_ends_at`: o prazo restante deve ser preservado. A migração não identifica nem modifica clientes automaticamente.

## Meta — checklist manual obrigatório

No Meta for Developers: crie um app do tipo apropriado ao caso vigente; adicione WhatsApp; configure empresa, domínio `avflowcrm.com.br` e a URL pública `https://avflowcrm.com.br/privacy.html`; registre a URL pública `https://avflowcrm.com.br/api/webhooks/meta`; use o mesmo verify token do secret; assine `messages` e `account_update`; configure o Embedded Signup v4; solicite permissões e acesso avançado exigidos pela documentação atual; conclua verificação empresarial e requisitos de Tech Provider quando aplicáveis. Confirme o novo domínio e a URL do webhook no painel antes de substituir qualquer configuração existente. Defina `META_APP_ID` e `META_CONFIG_ID` nas vars do Worker e `META_APP_SECRET` como secret. O fluxo troca o código de uso único no backend e guarda o token resultante criptografado com `ENCRYPTION_KEY`.

O Worker aceita `META_GRAPH_API_VERSION=v26.0` ou `v27.0`; sem a variável, continua usando v26.0. Não configure a variável em produção até concluir a validação e autorizar a migração. O changelog oficial da v27.0, lançada em 4 de novembro de 2026, não lista alterações nos endpoints de WhatsApp usados aqui; as mudanças publicadas tratam de Lead Ads, Pages e Marketing API. Isso não substitui testes na conta/app da Meta nem altera a versão do webhook. Embedded Signup, Graph API e a versão dos campos assinados no painel são configurações distintas.

O código envia texto, mídia, listas interativas e a mensagem interativa de encaminhamento para vendedor; não inclui envio de templates aprovados nem mensagens de produto do catálogo da Meta. O catálogo do AV Flow é interno e seus produtos são enviados individualmente em texto e fotos disponíveis, não em PDF. No envio automático, apenas a primeira foto ordenada de cada produto é enviada; o envio manual mantém todas as fotos. A alteração de Catalog Batch da Marketing API v27.0 não se aplica a esse fluxo.

Solicitações de atendimento humano aparecem para os usuários da empresa no cabeçalho e na caixa de entrada até serem resolvidas. Cada usuário pode ativar notificações do navegador pelo botão no AV Flow; elas exigem permissão e uma aba do aplicativo aberta, inclusive em segundo plano, e dependem da política de execução do navegador. A verificação ocorre a cada 20 segundos; solicitações já pendentes ao abrir a aba aparecem no aplicativo, sem gerar notificações retrospectivas. O e-mail existente para administradores e gerentes continua sujeito à configuração do serviço de e-mail. O testador mostra encaminhamentos simulados sem notificar usuários nem alterar conversas.

A regra opcional de formulário prioritário de WhatsApp é habilitada por empresa em `priority_form_settings`. Na primeira mensagem textual, exige nome, telefone, modelo, financiamento, nome limpo e bom score autodeclarados como "Sim", e prazo "O quanto antes". Um formulário compatível torna o lead quente (pontuação mínima 70), marca prioridade e sinaliza a equipe sem pausar a IA. Não substitui status definido manualmente, pendência financeira existente ou status comercial final; as declarações não constituem aprovação de crédito. A regra é idempotente por mensagem e o testador apenas simula a sinalização.

Com a mesma opção habilitada, quando a IA identificar pedido explícito de simulação de financiamento, oferece o botão "Pedir simulação". O clique registra o pedido e sinaliza a equipe; somente leads quentes, sem pendência financeira e com nome limpo e bom score autodeclarados e prontidão imediata identificados pela IA recebem prioridade adicional. O Theo não é pausado pelo registro. O pedido não é uma simulação bancária nem uma aprovação de crédito. O botão no testador é apenas uma simulação sem gravações ou avisos reais.

Em **Fluxos**, o modelo "Theo - GoO Elétricos" cria um rascunho com menu no primeiro contato e catálogo sob demanda. A opção no gatilho para substituir a saudação e o catálogo iniciais automáticos é explícita e exige um menu e a condição de primeiro contato; fluxos sem essa opção preservam o comportamento anterior. O menu aceita até dez opções, botão com até 20 caracteres e títulos com até 24 caracteres. Os IDs das opções devem ser únicos e corresponder às condições. Após o menu inicial, o modelo envia apenas o menu para saudações simples; se a primeira mensagem incluir uma pergunta ou pedido, permite que a IA responda em seguida. Esse comportamento depende da opção "Não responder à saudação simples no primeiro contato" na etapa da IA. Pedidos explícitos de atendimento humano seguem para a IA; menus antigos com a opção de equipe continuam registrando a solicitação e pausando a IA. O envio do catálogo é enfileirado e deve ser acompanhado nas mensagens e nos registros de entrega; enfileirar não confirma entrega. O testador avalia o fluxo exibido, inclusive alterações não salvas, e consulta a IA e a base da empresa quando o caminho chega à IA, mesmo que o atendimento automático esteja desativado; isso pode gerar custos da API. Ações comerciais e envios são simulados, e erros da IA são exibidos no testador. Para testar com clientes, é necessário publicar o fluxo separadamente, habilitar a IA, configurar a chave e conectar o WhatsApp; confirme o funcionamento com um número de teste e revise os dados autorizados do catálogo e da base de conhecimento.

No modelo GoO, a opção **Preços e pagamento** envia uma mensagem editável com as condições comerciais e enfileira o catálogo completo. O envio da fila ocorre no cron de cada minuto, fora da execução do webhook; o enfileiramento não confirma a entrega. Jobs com resultado de envio incerto exigem revisão e não são reenviados automaticamente. Mantenha a mensagem atualizada quando as condições mudarem. Alterar o modelo no código não modifica fluxos já publicados.

Nos atendimentos que chegam à IA com catálogo ativo, ela também pode identificar que o cliente está pesquisando ou escolhendo modelos, inclusive após qualificar o financiamento, e enfileirar o catálogo ainda pendente junto com a resposta. A identificação depende da IA. Não reenvia automaticamente um catálogo já enviado ou em andamento; falhas são sinalizadas à equipe.

Para oferecer coexistência com o WhatsApp Business App, use o `config_id` da configuração que a Meta forneceu com `featureType=whatsapp_business_app_onboarding`, `sessionInfoVersion=3` e Embedded Signup v4. O AV Flow usa `META_COEXISTENCE_CONFIG_ID` quando definido, ou `META_CONFIG_ID` como alternativa. No painel da Meta, assine os campos `messages`, `account_update`, `smb_message_echoes`, `history` e `smb_app_state_sync`; o Worker chama automaticamente `POST /{WABA_ID}/subscribed_apps` após conectar cada WABA e marca a integração com erro se a Meta não confirmar. A assinatura da conta não confirma que os campos estejam configurados no painel. Um administrador pode repetir a verificação em **Configurações > WhatsApp**; isso verifica a assinatura da WABA, não os campos do painel nem a entrega histórica. A mesma WABA não pode ser atribuída a outra organização; eventos de conta sem número que não possam ser associados de forma inequívoca são registrados como não correspondidos, sem serem enviados a múltiplos tenants.

Na caixa de entrada, **WhatsApp Web** abre o site oficial em outra aba. O usuário deve vincular o aparelho no WhatsApp Business App; o botão não configura coexistência nem sincronização por si só. Com a coexistência elegível e configurada, o AV Flow continua a receber os eventos disponibilizados pela Meta, sujeitos às limitações descritas abaixo.

O espelhamento de mensagens novas, edições e exclusões enviadas pelo WhatsApp Business usa `smb_message_echoes`; ecos são sempre outbound e nunca acionam o Theo. Edições e exclusões atualizam a mensagem original pela ID e falham explicitamente se ela não estiver no banco. Para importar o histórico, aplique também a migração `0010_whatsapp_history_sync.sql` e, em até 24 horas da conexão por coexistência, um administrador pode iniciar a solicitação na seção WhatsApp do CRM. A Meta aceita essa solicitação uma única vez; só a inicie depois de confirmar que o cliente autorizou o compartilhamento no WhatsApp Business App. O CRM processa mensagens históricas recebidas em `history` sem disparar respostas automáticas ou marcá-las como não lidas. Eventos `smb_app_state_sync` são aplicados à tabela auxiliar `whatsapp_business_app_contacts`, usando BSUID, telefone opcional e marcação de remoção sem apagar o registro; esses contatos sincronizados ainda não são leads nem conversas exibidas na caixa de entrada. Mensagens novas em que a Meta omite o telefone (`from`/`wa_id`) não podem ser associadas à caixa de entrada porque o modelo atual de conversas exige telefone; elas são registradas como falha, não convertidas em um telefone fictício. A Meta precisa aprovar a elegibilidade da plataforma/empresa; o link e a configuração, sozinhos, não concedem essa aprovação.

Webhooks com `type=unsupported` podem indicar tipo não suportado pela Cloud API (código 131051) ou mensagem indisponível para a API (131060), situação que a Meta documenta como comum na primeira mensagem a uma empresa em coexistência, inclusive em anúncios Click-to-WhatsApp. O CRM salva o evento e o código, mostra que o conteúdo não foi fornecido e não aciona o Theo sem conteúdo real. Não há API oficial para recuperar texto que a Meta omitiu; a mensagem deve ser consultada no WhatsApp Business. O timestamp recebido da mensagem ainda participa do cálculo de 24 horas; a Meta continua sendo a autoridade final ao aceitar ou recusar o envio. Mensagens com conteúdo de texto, referência de anúncio ou resposta `interactive.nfm_reply` são persistidas e podem iniciar o Theo; `flow_token` não é armazenado. Webhooks duplicados são deduplicados, e os jobs de IA são duráveis, tentados novamente com espera progressiva e protegidos por chave de idempotência. O evento não prova que o usuário viu ou enviou um texto que não esteja presente no payload.

Quando a conta retornada na coexistência contém vários números, o cliente seleciona o número no AV Flow. O token fica cifrado no servidor e a seleção fica válida por 15 minutos, vinculada à organização e ao usuário; registros expirados são excluídos pela rotina diária ou no próximo acesso da organização. A migração `0009_whatsapp_pending_signup.sql` é obrigatória antes do deploy. Eventos com falha retornam HTTP 500 para permitir reenvio pela Meta e são deduplicados por integração; as respostas do Theo também ficam em uma fila D1 para recuperação pelo cron, sem duplicar envios já aceitos. A retenção e o monitoramento dos jobs precisam ser revisados operacionalmente.

Para a classificação de pendência financeira e as ações de exclusão da caixa de entrada, aplique as migrações `0017_lead_financial_pending.sql` e `0018_deleted_whatsapp_messages.sql` antes do deploy. A exclusão remove mensagens ou conversas somente do AV Flow, não do WhatsApp do cliente; identificadores externos são mantidos para impedir a reimportação das mensagens excluídas. Excluir uma conversa também remove suas notas internas, mas não exclui o lead.

Teste primeiro com o número de teste e use o fluxo Embedded Signup v4 integrado em Configurações. O callback fornece WABA ID, Phone Number ID e código de autorização de curta duração; o Worker troca o código imediatamente. No Login do Facebook para Empresas, habilite as opções OAuth e Login com SDK JavaScript exigidas pela documentação atual e permita o domínio HTTPS do app. Confirme `whatsapp_business_management` e `whatsapp_business_messaging` conforme o fluxo aprovado. A implementação está no repositório; App Review, acesso avançado, elegibilidade e liberação para produção dependem da Meta.

Coexistência não deve ser oferecida sem o fluxo oficial habilitado e confirmação de elegibilidade. Antes de conectar, informe impactos sobre o aplicativo atual e histórico; nunca migre ou remova um número automaticamente.

## Diagnóstico

- Verificação falha: confira URL HTTPS, verify token e parâmetros `hub.*`.
- POST 401: compare App Secret e assinatura do corpo bruto.
- Evento sem empresa: `phone_number_id` não está associado de forma única a uma integração conectada.
- Envio 401/403: token, permissões, app review ou ativo empresarial incorretos.
- Modelo obrigatório: janela de atendimento encerrada; enviar apenas template aprovado.

## Rollback, backup e custos

Use versões de deploy do Cloudflare para rollback e migrações aditivas; não reverta schema destrutivamente sem backup/export. Agende exportação D1, teste restauração e restrinja acesso. Workers, D1, Queues e R2 têm franquias e limites que mudam; consulte as páginas oficiais antes do lançamento e configure alertas. A Meta pode cobrar mensagens conforme categoria, país e janela vigente. Não há promessa de custo zero.

## Confirmação de e-mail

O cadastro envia um link de confirmação (válido por 24 h) pela API da Resend. A exigência só vale quando os dois itens abaixo estão configurados; sem eles, o cadastro entra direto, como antes.

1. Crie uma conta em resend.com e verifique um domínio seu (o `workers.dev` não envia e-mail).
2. Defina o remetente em `wrangler.toml` → `[vars]` → `EMAIL_FROM = "AV Flow CRM <no-reply@seudominio.com>"` e a chave com `pnpm exec wrangler secret put RESEND_API_KEY`.
3. Faça o deploy. Contas existentes e convidados contam como verificados; contas novas não confirmadas em 3 dias são removidas pela limpeza diária.

## Limpeza de contas inativas

Uma tarefa diária (cron `0 6 * * *`, definida em `wrangler.toml`) remove contas abandonadas: empresa criada há mais de 14 dias, com um único usuário, sem leads, contatos, conversas, vendas ou integrações e sem acesso nos últimos 14 dias. Contas com qualquer uso, e superadmins, nunca são removidas. Ajuste `INACTIVE_DAYS` em `worker/cleanup.ts` se quiser outro prazo. Atualize a política de retenção/privacidade para mencionar essa regra.

## Pendências antes de produção

- Provisionar D1 e aplicar migração.
- Implementar recuperação de senha por provedor de e-mail e convites.
- Conectar Queue e processador completo dos eventos.
- Armazenar tokens por organização em solução criptografada/secret store adequada.
- Implementar envio Graph API e mídia com credenciais de teste.
- Executar testes A/B de isolamento e E2E em ambiente publicado.
- Concluir App Review/Business Verification e teste real de envio/recebimento.
- Revisão jurídica LGPD, política de retenção, termos e processo de titulares.

## Atendimento por menus sem IA

A migração `0042_catalog_continuation_menu.sql` guarda o menu de continuidade junto ao envio do catálogo. Aplique as migrações antes de publicar o novo Worker. O menu é enviado somente depois do aceite de todos os itens pela API; aceite não comprova entrega ou leitura. Se o cliente enviar outra mensagem, a equipe assumir ou o fluxo for bloqueado, o menu antigo não é enviado.

Em **Fluxos → Novo fluxo**, estão disponíveis **Atendimento por menus — Sem IA** e **Exemplo Goo Elétricos — Sem IA**. Cada criação gera um rascunho independente na empresa autenticada. Nenhuma conta é cadastrada ou ativada automaticamente. Personalize a cópia genérica com as condições comerciais da empresa; o exemplo Goo contém as informações fornecidas para Itajubá.

O gatilho permite ativar o modo sem IA. Esse modo não aceita ações de IA, tem prioridade sobre o assistente nas mensagens recebidas pelo WhatsApp e impede retomadas automáticas por IA. O atendimento humano continua protegido. Publique apenas um atendimento sem IA por empresa; a API rejeita uma segunda publicação enquanto houver outro ativo. Os fluxos antigos não são removidos. Os modelos não dependem de chave OpenAI ou de ativação do assistente. Este modo está integrado ao WhatsApp; não altera o atendimento do webchat.

No modo sem IA, conecte cada ação de catálogo a um menu final. A fila guarda uma cópia desse menu no momento do pedido. O catálogo considera os produtos aprovados e autorizados da empresa, sem inventar preços ou estoque. Falhas e resultados incertos aparecem nos registros de envio. A solicitação de simulação pausa o atendimento para a equipe orientar a coleta segura dos dados; não executa uma análise de crédito.

Com `0043_menu_automation_sessions.sql`, cada atendimento por menus mantém uma sessão por conversa. O prazo inicial é de 30 minutos, editável no gatilho; ao expirar, o Worker envia a mensagem configurada e resolve a conversa. Uma nova mensagem do cliente reinicia o fluxo pela saudação, inclusive para contatos com histórico anterior à publicação. A escolha de atendimento humano transfere o controle e não é encerrada pelo temporizador. A opção **Encerrar atendimento** fecha a sessão imediatamente. O cron de um minuto processa expirações.

Aplique as migrações pendentes e publique o Worker antes de ativar o fluxo. Valide o modelo no simulador e faça uma conversa com o número de teste da empresa; nenhuma conta ou conversa é ativada automaticamente pela criação do modelo.
