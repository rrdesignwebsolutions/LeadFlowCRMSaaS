# AV Flow CRM — arquitetura e plano de evolução

**AV significa Acelera Vendas.**

## Estado verificável

O provisionamento Payload do Figma Make não foi disponibilizado pelo ambiente. Este repositório usa uma alternativa portátil e econômica: React/Vite publicado como assets de um Cloudflare Worker, API no mesmo domínio e Cloudflare D1. O código está implementado, mas a persistência remota e a integração Meta **não estão ativas** até criar o D1, aplicar as migrações e configurar segredos.

## Componentes e fluxo

```mermaid
flowchart LR
  U[Usuário] -->|HTTPS| W[Cloudflare Worker]
  W --> A[Assets React]
  W -->|SQL parametrizado| D[(D1)]
  M[Meta Graph API] -->|Webhook assinado| W
  W -->|Cloud API com token secreto| M
  W -. evolução .-> Q[Cloudflare Queue]
  W -. mídia necessária .-> R[R2]
```

- **Frontend:** React, TypeScript, design system local e API same-origin.
- **Backend:** Worker sem framework; cookies `HttpOnly`, `Secure`, `SameSite=Lax`.
- **Banco:** D1/SQLite, migrações versionadas, `organization_id` em todas as entidades privadas.
- **Assíncrono:** webhook apenas valida e registra eventos idempotentes. Antes de escala de produção, conectar Queue para processamento e retentativas.
- **Aprendizado da IA:** com ativação explícita, o Worker processa periodicamente mensagens humanas atribuídas ao membro de referência e mantém um perfil comercial por organização. O perfil é recuperado nos próximos atendimentos apenas como orientação de estilo; dados comerciais continuam vindo da base aprovada.
- **Segredos:** somente bindings/secrets do Worker. Tokens Meta nunca são enviados ao navegador nem armazenados nas tabelas desta versão.

## Fronteira de segurança multiempresa

O Worker resolve `user_id`, `organization_id` e papel exclusivamente pela sessão. IDs de organização enviados pelo cliente são ignorados. Toda consulta privada inclui `WHERE organization_id = ?`. Operações administrativas devem ainda validar papel. D1 não oferece RLS: a camada de API e testes de isolamento são controles obrigatórios.

## Fluxos

1. **Cadastro:** valida entrada → PBKDF2 no Worker → transação lógica via batch cria empresa, usuário, membro admin e assinatura → sessão.
2. **Login:** limite por conta (5 falhas, bloqueio de 15 min) → sessão aleatória persistida apenas como SHA-256 → cookie seguro.
3. **WhatsApp:** Embedded Signup v4 retorna código de curta duração ao backend → backend troca o código sem expor o App Secret → valida Phone Number ID com a Graph API → cifra o token por organização e assina o WABA no webhook. A disponibilidade em produção ainda depende das aprovações e credenciais da Meta.
4. **Entrada:** Meta chama webhook → HMAC `X-Hub-Signature-256` → resolve mensagens/status por `phone_number_id` e `account_update` por WABA ID → grava evento com chave idempotente → mensagens criam contato/conversa; exclusão ou desautorização do app revoga o token armazenado, e restrições/offboarding sinalizam a integração para revisão.
5. **Saída:** usuário autenticado → valida organização, integração e janela de atendimento → cria estado `queued` → Graph API → persiste ID/status real. Não marcar entregue antes do webhook.
6. **Atribuição:** aceitar somente referência CTWA/Lead Ads, UTM capturada, CSV mapeado ou correção manual auditada. Ausência de evidência permanece `unknown`.
7. **Aprendizado contínuo:** a empresa escolhe um membro ativo como referência (Anderson é sugerido quando há um único membro com esse nome). O perfil analisa atendimentos de WhatsApp e chat do site, diferencia cliente, IA e atendentes usando direção, `is_ai` e `sent_by`, e não atribui mensagens sem autoria ao vendedor. Apenas registros da tabela `sales` contam como vendas confirmadas. O resumo persistido não deve armazenar conversas ou dados pessoais e nunca substitui preços, políticas ou condições aprovadas; o recurso é desligado por padrão e o processamento pela OpenAI pode gerar custos.

## Páginas

- Entrar, criar conta, recuperar senha e aceitar convite.
- Visão geral.
- Caixa de entrada (conversas, mensagens, qualificação).
- Leads/funil, tarefas, campanhas, importações e relatórios.
- Equipe, integrações, plano, segurança e privacidade.
- Superadmin isolado, sem leitura padrão do conteúdo de conversas.

## Permissões

| Ação | Superadmin | Admin | Gerente | Atendente |
|---|---:|---:|---:|---:|
| Infraestrutura e suspensão | Sim | Não | Não | Não |
| Configurar integração/plano/equipe | Não por padrão | Sim | Não | Não |
| Relatórios e exportação | Metadados | Sim | Sim | Próprios |
| Atender e qualificar | Suporte auditado | Sim | Sim | Sim |
| Excluir/exportar dados LGPD | Fluxo auditado | Sim | Solicita | Não |

## Pastas

`src/` interface; `worker/` API; `migrations/` D1; `docs/` arquitetura, implantação e conformidade; `tests/` testes automatizados.

## Plano de testes

- Unitários: normalização, métricas, assinatura, idempotência e validação.
- Integração local D1: cadastro/login, expiração, CRUD, histórico e isolamento A/B.
- Contrato Meta: fixtures sanitizadas para webhook válido, inválido, duplicado e fora de ordem.
- E2E: acessibilidade, responsividade e fluxos críticos.
- Externos: envio/recebimento com número de teste e credenciais autorizadas; não executados neste ambiente.

## Modelo e retenção

O SQL está em `migrations/0001_initial.sql`. Conteúdo de mensagem é dado pessoal: definir prazo contratual, excluir após o prazo e manter somente auditoria mínima. Exportação e exclusão devem ser jobs auditados. Backups D1 e restauração precisam ser ensaiados antes de produção. Política, termos, bases legais, controlador/operador e atendimento de titulares exigem revisão jurídica brasileira.
