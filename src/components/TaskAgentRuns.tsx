import { lazy, Suspense, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, formatDate } from "../api";
import { AGENT_TEXT } from "../agents-i18n";
import { useLang } from "../i18n/LangContext";
import { ErrorBox, Markdown } from "./UI";

// agent 的結果常含表格與連結：用完整的 Markdown 轉譯（不轉譯原始 HTML、只放行 http(s) 連結），分開載入。
const RichMarkdown = lazy(() => import("./RichMarkdown"));

interface RunEvent { source: string; kind: string; content: string; created_at: string }
interface AgentRun {
  id: string; connection_name: string; instruction: string; status: string; attempts: number; last_error: string | null;
  created_at: string; created_by_name: string | null; events: RunEvent[]; can_cancel: boolean;
}
interface RunsData { runs: AgentRun[]; agents: Array<{ id: string; name: string; project_id: string | null }>; can_dispatch: boolean }

const STATUS_STYLE: Record<string, string> = { failed: "border-danger text-danger", waiting: "border-warn text-warn", done: "border-ok text-ok", cancelled: "text-star-dim" };

/** 任務面板上的 Agent 區：派工給 agent、看每次派工的時間軸（送出、進度、交接、問題、結果）。 */
export function TaskAgentRuns({ taskId }: { taskId: string }) {
  const { lang } = useLang();
  const text = AGENT_TEXT[lang];
  const [data, setData] = useState<RunsData | null>(null);
  const [agentId, setAgentId] = useState("");
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => api<RunsData>(`/tasks/${taskId}/agent-runs`).then((value) => { setData(value); setAgentId((current) => current || value.agents[0]?.id || ""); }).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  useEffect(() => { void load(); }, [taskId]);
  // 派工在背景送出，agent 也隨時會回報：有還沒結束的派工時自動更新（剛派出去時快一點）。
  const active = data?.runs.some((run) => ["queued", "sent", "in_progress", "waiting"].includes(run.status)) ?? false;
  const sending = data?.runs.some((run) => run.status === "queued") ?? false;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => { void load(); }, sending ? 3_000 : 20_000);
    return () => window.clearInterval(timer);
  }, [active, sending, taskId]);

  const dispatch = async () => {
    setBusy(true); setError("");
    try { await api(`/tasks/${taskId}/agent-runs`, { method: "POST", body: JSON.stringify({ agent_id: agentId, instruction }) }); setInstruction(""); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); }
  };
  const cancel = async (run: AgentRun) => {
    if (!window.confirm(text.runCancelConfirm)) return;
    try { await api(`/agent-runs/${run.id}/cancel`, { method: "POST" }); await load(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  if (!data) return error ? <ErrorBox message={error} /> : null;
  return <div className="space-y-4">
    {error && <ErrorBox message={error} />}
    {data.can_dispatch && (data.agents.length ? <div className="space-y-2 rounded-card border border-nexus-line p-3">
      <select aria-label={text.pick} className="w-full" value={agentId} onChange={(event) => setAgentId(event.target.value)}>{data.agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>
      <textarea aria-label={text.instruction} className="min-h-20 w-full" placeholder={text.instruction} value={instruction} maxLength={10000} onChange={(event) => setInstruction(event.target.value)} />
      <button className="btn" disabled={busy || !agentId || !instruction.trim()} onClick={() => void dispatch()}>{busy ? text.dispatching : text.dispatch}</button>
    </div> : <p className="text-sm text-star-dim">{text.noAgents} <Link className="text-psi underline" to="/agents">{text.manage}</Link></p>)}
    {data.runs.length === 0 && <p className="text-sm text-star-dim">{text.noRuns}</p>}
    {data.runs.map((run) => <article className="rounded-card border border-nexus-line p-3" key={run.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold">{run.connection_name}</p>
          <p className="text-xs text-star-dim">{text.requestedBy}：{run.created_by_name ?? ""} · {formatDate(run.created_at, true, lang)}{run.attempts > 1 ? ` · ${text.attempts.replace("{count}", String(run.attempts))}` : ""}</p>
        </div>
        <span className={`badge ${STATUS_STYLE[run.status] ?? ""}`}>{text.status[run.status] ?? run.status}</span>
      </div>
      <p className="mt-2 whitespace-pre-wrap text-sm">{run.instruction}</p>
      <ol className="mt-3 space-y-2 border-l border-nexus-line pl-3">{run.events.map((event, index) => <li key={index} className="text-sm">
        <p className="text-xs text-star-dim">{text.kind[event.kind] ?? event.kind} · {formatDate(event.created_at, true, lang)}</p>
        {event.source === "agent" ? <Suspense fallback={<Markdown content={event.content} className="space-y-1 text-sm leading-6" />}><RichMarkdown content={event.content} className="space-y-2 text-sm leading-6" /></Suspense> : <p className={event.kind === "error" ? "text-danger" : "text-star-dim"}>{event.content}</p>}
      </li>)}</ol>
      {run.can_cancel && <button className="btn-secondary mt-3 !px-3 !py-1.5" onClick={() => void cancel(run)}>{text.runCancel}</button>}
    </article>)}
  </div>;
}
