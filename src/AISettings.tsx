import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { Bot, FileText, Trash2, Upload } from "lucide-react";
import { api, errorMessage } from "./api";

type Doc = { id: string; name: string; size: number; sourceType: string; sourceUrl: string | null; question: string | null; answer: string | null; createdAt: string };
type Settings = { enabled: boolean; leadClassificationEnabled: boolean; assistantName: string; instructions: string; mediaProcessingEnabled: boolean; recommendedProductPhotoEnabled: boolean; followupEnabled: boolean; followupSequenceEnabled: boolean; followupIncludeExisting: boolean; financingPrivateHandoffEnabled: boolean; responseStyle: string; businessDescription: string; language: string; learningEnabled: boolean; learningReferenceUserId: string | null };
type AiMode = "off" | "reply" | "classify";
type LearningReference = { id: string; name: string; status: string };
type Learning = { profile: string; learnedSamples: number; lastLearnedAt: string | null };

export default function AISettings({ canEdit, classificationOnly = false }: { canEdit: boolean; classificationOnly?: boolean }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [aiMode, setAiMode] = useState<AiMode>("off");
  const [ready, setReady] = useState(true);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [learning, setLearning] = useState<Learning>({ profile: "", learnedSamples: 0, lastLearnedAt: null });
  const [learningReferences, setLearningReferences] = useState<LearningReference[]>([]);
  const [suggestedLearningReferenceUserId, setSuggestedLearningReferenceUserId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const s = await api<{
          settings: Settings;
          serverReady: boolean;
          learning: Learning;
          learningReferenceOptions: LearningReference[];
          suggestedLearningReferenceUserId: string | null;
        }>("/api/ai/settings");
      const d = classificationOnly
        ? { results: [] as Doc[] }
        : await api<{ results: Doc[] }>("/api/ai/knowledge");
      setSettings(s.settings);
      setAiMode(s.settings.leadClassificationEnabled ? "classify" : s.settings.enabled ? "reply" : "off");
      setReady(s.serverReady);
      setLearning(s.learning);
      setLearningReferences(s.learningReferenceOptions);
      setSuggestedLearningReferenceUserId(s.suggestedLearningReferenceUserId);
      setDocs(d.results);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [classificationOnly]);
  useEffect(() => { void load(); }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true); setError(""); setMessage("");
    try {
      await api("/api/ai/settings", {
        method: "PUT",
        body: classificationOnly
          ? { leadClassificationEnabled: aiMode === "classify" }
          : {
          enabled: aiMode === "reply",
          leadClassificationEnabled: aiMode === "classify",
          assistantName: form.get("assistantName"),
          instructions: form.get("instructions"),
          mediaProcessingEnabled: form.get("mediaProcessingEnabled") === "on",
          recommendedProductPhotoEnabled: form.get("recommendedProductPhotoEnabled") === "on",
          followupEnabled: form.get("followupEnabled") === "on",
          followupSequenceEnabled: form.get("followupSequenceEnabled") === "on",
          followupIncludeExisting: form.get("followupIncludeExisting") === "on",
          financingPrivateHandoffEnabled: form.get("financingPrivateHandoffEnabled") === "on",
          learningEnabled: form.get("learningEnabled") === "on",
          learningReferenceUserId: form.get("learningReferenceUserId") || null,
          responseStyle: form.get("responseStyle"),
          businessDescription: form.get("businessDescription"),
          language: form.get("language"),
        },
      });
      setMessage("Configurações salvas.");
      await load();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setBusy(true); setError(""); setMessage("Lendo o PDF, pode levar alguns segundos...");
    try {
      const body = new FormData();
      body.set("file", file);
      const response = await fetch("/api/ai/knowledge", { method: "POST", body, credentials: "same-origin" });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Falha ao enviar o PDF.");
      setMessage("PDF adicionado à base de conhecimento.");
      await load();
    } catch (e) { setError(errorMessage(e)); setMessage(""); } finally { setBusy(false); input.value = ""; }
  }

  async function remove(id: string) {
    if (!confirm("Remover este documento da base de conhecimento?")) return;
    try { await api(`/api/ai/knowledge/${id}`, { method: "DELETE" }); await load(); } catch (e) { setError(errorMessage(e)); }
  }

  async function addFaq(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true); setError(""); setMessage("");
    try {
      await api("/api/ai/knowledge/faq", {
        method: "POST",
        body: { question: values.get("question"), answer: values.get("answer") },
      });
      form.reset();
      setMessage("Pergunta e resposta adicionadas à base de conhecimento.");
      await load();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }

  async function importWebsite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true); setError(""); setMessage("Importando o conteúdo público do site...");
    try {
      await api("/api/ai/knowledge/website", {
        method: "POST",
        body: { url: values.get("url") },
      });
      form.reset();
      setMessage("Página adicionada à base de conhecimento.");
      await load();
    } catch (e) { setError(errorMessage(e)); setMessage(""); } finally { setBusy(false); }
  }

  if (!settings) return error ? <p className="auth-error" role="alert">{error}</p> : null;

  return (
    <section className="panel spaced">
      <div className="panel-title">
        <div><h2><Bot size={18} /> {classificationOnly ? "Classificação de leads por IA" : "Assistente de IA"}</h2><p>{classificationOnly ? "Ative a classificação silenciosa dos leads. A IA não responde aos clientes." : "Escolha entre respostas automáticas, classificação silenciosa ou IA desativada."}</p></div>
        <span className={aiMode !== "off" && ready ? "tag" : "tag warning"}>{!ready && aiMode !== "off" ? "Chave pendente" : aiMode === "reply" ? "Respostas automáticas" : aiMode === "classify" ? "Classificação silenciosa" : "Desligado"}</span>
      </div>
      {!ready && <p className="muted">Configure o segredo OPENAI_API_KEY no Worker para ativar respostas ou classificação de leads.</p>}
      <form className="form" onSubmit={save}>
        <fieldset className="form">
          <legend>Modo de uso da IA</legend>
          {!classificationOnly && <label><span><input type="radio" name="aiMode" value="reply" checked={aiMode === "reply"} onChange={() => setAiMode("reply")} disabled={!canEdit || !ready} /> Responder automaticamente aos clientes</span></label>}
          <label><span><input type="radio" name="aiMode" value="classify" checked={aiMode === "classify"} onChange={() => setAiMode("classify")} disabled={!canEdit || !ready} /> Classificar leads sem responder na conversa</span></label>
          <label><span><input type="radio" name="aiMode" value="off" checked={aiMode === "off"} onChange={() => setAiMode("off")} disabled={!canEdit} /> IA desativada</span></label>
          {aiMode === "classify" && <small className="muted">A IA avalia novos contatos em segundo plano. Não envia mensagens nem altera a execução de fluxos ou menus. A análise pode gerar custos de API.</small>}
        </fieldset>
        {!classificationOnly && <>
        <label>Nome do assistente<input name="assistantName" defaultValue={settings.assistantName} maxLength={60} disabled={!canEdit} /></label>
        <label>Estilo de resposta
          <select name="responseStyle" defaultValue={settings.responseStyle} disabled={!canEdit}>
            <option value="conservative">Conservador</option>
            <option value="balanced">Equilibrado</option>
            <option value="creative">Criativo, sem inventar informações</option>
          </select>
        </label>
        <label>Idioma preferido
          <select name="language" defaultValue={settings.language} disabled={!canEdit}>
            <option value="pt-BR">Português (Brasil)</option>
            <option value="en">English</option>
            <option value="es">Español</option>
          </select>
        </label>
        <label>Sobre a empresa
          <textarea name="businessDescription" rows={4} maxLength={4000} defaultValue={settings.businessDescription} disabled={!canEdit} placeholder="Descreva a empresa e o que ela oferece." />
        </label>
        <label>Instruções da empresa (tom, horários, políticas, o que nunca prometer)
          <textarea name="instructions" rows={12} defaultValue={settings.instructions} disabled={!canEdit} />
        </label>
        <div className="panel spaced">
          <div className="panel-title">
            <div><h3>Aprendizado contínuo com atendimento humano</h3><p>Use o Anderson como referência principal para o estilo comercial do Theo.</p></div>
          </div>
          <label>Atendente de referência
            <select
              name="learningReferenceUserId"
              defaultValue={settings.learningReferenceUserId ?? suggestedLearningReferenceUserId ?? ""}
              disabled={!canEdit || learningReferences.length === 0}
            >
              <option value="">Selecione um membro da equipe</option>
              {learningReferences.map((member) => (
                <option key={member.id} value={member.id} disabled={member.status !== "active"}>
                  {member.name}{member.status !== "active" ? " (inativo)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>
              <input
                type="checkbox"
                name="learningEnabled"
                defaultChecked={settings.learningEnabled}
                disabled={!canEdit || !learningReferences.some((member) => member.status === "active")}
              />
              Aprender com os atendimentos desse membro
            </span>
          </label>
          <small className="muted">
            No WhatsApp e no chat do site, o AV Flow separa mensagens de clientes, da IA e de atendentes pelo autor registrado. Mensagens sem autoria identificável não são atribuídas ao Anderson; vendas só entram como confirmadas quando registradas no CRM. O perfil aprendido orienta apenas o estilo, sem substituir as informações comerciais. Trechos são processados pela OpenAI e podem gerar custos de API.
          </small>
          {learning.learnedSamples > 0 ? (
            <div>
              <p className="muted">
                {learning.learnedSamples} exemplos analisados
                {learning.lastLearnedAt ? ` · atualização ${new Date(learning.lastLearnedAt).toLocaleString("pt-BR")}` : ""}
              </p>
              {learning.profile && <p className="muted whitespace-pre-wrap">{learning.profile}</p>}
            </div>
          ) : (
            <p className="muted">
              {settings.learningEnabled
                ? "O histórico atribuído ao membro será processado automaticamente; novos atendimentos atualizarão a memória."
                : "Ative o aprendizado para iniciar o processamento do histórico e atualizar a memória com novos atendimentos."}
            </p>
          )}
        </div>
        <label>
          <span>
            <input type="checkbox" name="recommendedProductPhotoEnabled" defaultChecked={settings.recommendedProductPhotoEnabled} disabled={!canEdit} />
            Enviar foto principal ao recomendar um modelo
          </span>
          <small className="muted">A IA envia a foto principal e os dados do produto recomendado. Se não conseguir enviar a foto, solicita ajuda à equipe.</small>
        </label>
        <label>
          <span>
            <input type="checkbox" name="followupEnabled" defaultChecked={settings.followupEnabled} disabled={!canEdit} />
            Retomar conversas automaticamente após 15 minutos
          </span>
          <small className="muted">Sem a sequência abaixo, é uma tentativa por pausa, até três por conversa. Ignora atendimentos encerrados, solicitações à equipe e recusas identificadas. Sujeito à janela do WhatsApp e a custos da IA.</small>
        </label>
        <label>
          <span>
            <input type="checkbox" name="followupSequenceEnabled" defaultChecked={settings.followupSequenceEnabled} disabled={!canEdit} />
            Usar sequência de até quatro retomadas por pausa
          </span>
          <small className="muted">Após 15 minutos, mais duas tentativas com 30 minutos entre elas e uma última 23 horas após a mensagem do cliente. A IA pode decidir não enviar; falhas interrompem a sequência.</small>
        </label>
        <label>
          <span>
            <input type="checkbox" name="followupIncludeExisting" defaultChecked={settings.followupIncludeExisting} disabled={!canEdit} />
            Incluir conversas atuais elegíveis na sequência
          </span>
          <small className="muted">Pode iniciar retomadas em conversas anteriores à ativação, respeitando a janela de 24 horas e as regras de segurança.</small>
        </label>
        <label>
          <span>
            <input type="checkbox" name="financingPrivateHandoffEnabled" defaultChecked={settings.financingPrivateHandoffEnabled} disabled={!canEdit} />
            Transferir à equipe antes de solicitar dados de financiamento
          </span>
          <small className="muted">O assistente pausa e avisa a equipe antes de pedir os dados no WhatsApp. A conversa protegida não poderá ser devolvida à IA; as mensagens continuam disponíveis à equipe no CRM.</small>
        </label>
        <label>
          <span>
            <input type="checkbox" name="mediaProcessingEnabled" defaultChecked={settings.mediaProcessingEnabled} disabled={!canEdit || !ready} />
            Permitir que a IA analise áudios e imagens recebidos
          </span>
          <small className="muted">Quando ativado, mídias recebidas são enviadas à OpenAI para transcrição ou análise visual e podem gerar custos de API. Desativado por padrão.</small>
        </label>
        </>}
        {canEdit && <button className="button" disabled={busy}>Salvar</button>}
      </form>

      {!classificationOnly && <>
      <div className="panel-title spaced"><div><h2>Base de conhecimento</h2><p>Envie PDFs com catálogo, preços, especificações e fotos (até 10 MB)</p></div></div>
      {canEdit && (
        <label className="button secondary">
          <Upload size={16} /> Enviar PDF
          <input type="file" accept="application/pdf" hidden onChange={upload} disabled={busy} />
        </label>
      )}
      {canEdit && (
        <div className="grid gap-4 md:grid-cols-2">
          <form className="form panel" onSubmit={addFaq}>
            <h3>Pergunta e resposta</h3>
            <label>Pergunta<input name="question" maxLength={1000} required disabled={busy} /></label>
            <label>Resposta<textarea name="answer" rows={4} maxLength={5000} required disabled={busy} /></label>
            <button className="button" disabled={busy}>Adicionar resposta</button>
          </form>
          <form className="form panel" onSubmit={importWebsite}>
            <h3>Importar uma página pública</h3>
            <label>URL segura (HTTPS)<input name="url" type="url" placeholder="https://suaempresa.com.br/ajuda" required disabled={busy} /></label>
            <p className="muted">O AV Flow importa somente texto público; páginas de até 1 MB e conteúdo de até 30 mil caracteres.</p>
            <button className="button secondary" disabled={busy}>Importar página</button>
          </form>
        </div>
      )}
      {docs.length === 0 ? <p className="muted">Nenhum documento enviado.</p> : (
        <ul className="modal-list">
          {docs.map((d) => (
            <li key={d.id}><FileText size={16} /> {d.name} <small>({d.sourceType === "faq" ? "Pergunta e resposta" : d.sourceType === "website" ? "Site" : "PDF"} · {Math.ceil(d.size / 1000)} mil caracteres)</small>
              {d.sourceUrl && <a href={d.sourceUrl} target="_blank" rel="noreferrer">Abrir fonte</a>}
              {canEdit && <button className="icon-button" aria-label={`Remover ${d.name}`} onClick={() => void remove(d.id)}><Trash2 size={16} /></button>}
            </li>
          ))}
        </ul>
      )}
      {message && <p className="muted" role="status">{message}</p>}
      {error && <p className="auth-error" role="alert">{error}</p>}
      <p className="muted">A IA oferece falar com um vendedor quando identifica um lead quente que precisa de ajuda para fechar a compra. Pedidos diretos de atendimento são registrados e encaminhados; a conversa só fica pausada quando uma pessoa assume ou envia uma mensagem manual.</p>
      <p className="muted">Na caixa de entrada, atribua uma conversa a um membro para manter a IA pausada até devolvê-la ao assistente. Ao retomar, a IA tenta responder à última mensagem de texto pendente, respeitando a janela de 24 horas do WhatsApp.</p>
      <p className="muted">Leads interessados sem uma forma de pagamento viável ficam em Pendência financeira, não como Quente. A IA reavalia quando surgir uma alternativa de pagamento.</p>
      </>}
    </section>
  );
}
