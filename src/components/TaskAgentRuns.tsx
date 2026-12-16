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
  id: string; connection_name: string; delivery: string | null; trigger: string; instruction: string; status: string; attempts: number; last_error: string | null;
  created_at: string; created_by_name: string | null; events: RunEvent[]; can_cancel: boolean;
}
interface AgentSchedule {
  id: string; agent_name: string | null; instruction: string; frequency: string; weekday: number | null; month_day: number | null; time_of_day: string;
  enabled: number; next_run_at: string; last_run_at: string | null; created_by_name: string | null; can_manage: boolean;
}
interface RunsData { runs: AgentRun[]; schedules: AgentSchedule[]; agents: Array<{ id: string; name: string; project_id: string | null }>; can_dispatch: boolean }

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
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [timing, setTiming] = useState({ frequency: "weekly", weekday: "1", month_day: "1", time_of_day: "09:00" });
  const addSchedule = async () => {
    setBusy(true); setError("");
    try {
      await api(`/tasks/${taskId}/agent-schedules`, { method: "POST", body: JSON.stringify({ agent_id: agentId, instruction, frequency: timing.frequency, weekday: Number(timing.weekday), month_day: Number(timing.month_day), time_of_day: timing.time_of_day }) });
      setInstruction(""); setScheduleOpen(false); await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); }
  };
  const toggleSchedule = async (schedule: AgentSchedule) => {
    try { await api(`/agent-schedules/${schedule.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !schedule.enabled }) }); await load(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const removeSchedule = async (schedule: AgentSchedule) => {
    if (!window.confirm(text.scheduleRemoveConfirm)) return;
    try { await api(`/agent-schedules/${schedule.id}`, { method: "DELETE" }); await load(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const describe = (schedule: AgentSchedule) => (text.scheduleSummary[schedule.frequency] ?? "")
    .replace("{time}", schedule.time_of_day).replace("{weekday}", text.weekdays[schedule.weekday ?? 0] ?? "").replace("{day}", String(schedule.month_day ?? ""));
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
      {scheduleOpen && <div className="grid grid-cols-2 gap-2">
        <label className="text-xs text-star-dim">{text.frequency}<select aria-label={text.frequency} className="mt-1 w-full" value={timing.frequency} onChange={(event) => setTiming({ ...timing, frequency: event.target.value })}><option value="daily">{text.daily}</option><option value="weekly">{text.weekly}</option><option value="monthly">{text.monthly}</option></select></label>
        {timing.frequency === "weekly" && <label className="text-xs text-star-dim">{text.weekday}<select aria-label={text.weekday} className="mt-1 w-full" value={timing.weekday} onChange={(event) => setTiming({ ...timing, weekday: event.target.value })}>{text.weekdays.map((day, index) => <option key={index} value={index}>{day}</option>)}</select></label>}
        {timing.frequency === "monthly" && <label className="text-xs text-star-dim">{text.monthDay}<select aria-label={text.monthDay} className="mt-1 w-full" value={timing.month_day} onChange={(event) => setTiming({ ...timing, month_day: event.target.value })}>{Array.from({ length: 28 }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}</select></label>}
        <label className="text-xs text-star-dim">{text.time}<input aria-label={text.time} className="mt-1 w-full" type="time" value={timing.time_of_day} onChange={(event) => setTiming({ ...timing, time_of_day: event.target.value })} /></label>
      </div>}
      <div className="flex flex-wrap gap-2">
        {scheduleOpen
          ? <><button className="btn" disabled={busy || !agentId || !instruction.trim() || !timing.time_of_day} onClick={() => void addSchedule()}>{busy ? text.creating : text.scheduleAdd}</button><button className="btn-secondary" onClick={() => setScheduleOpen(false)}>{text.cancel}</button></>
          : <><button className="btn" disabled={busy || !agentId || !instruction.trim()} onClick={() => void dispatch()}>{busy ? text.dispatching : text.dispatch}</button><button className="btn-secondary" onClick={() => setScheduleOpen(true)}>{text.scheduleAdd}</button></>}
      </div>
    </div> : <p className="text-sm text-star-dim">{text.noAgents} <Link className="text-psi underline" to="/agents">{text.manage}</Link> · <Link className="text-psi underline" to="/agents#guide">{text.guide}</Link></p>)}
    {data.schedules.length > 0 && <section className="space-y-2">
      <h4 className="text-xs font-semibold text-star-dim">{text.schedules}</h4>
      {data.schedules.map((schedule) => <div className="flex flex-wrap items-center gap-2 rounded-card border border-nexus-line p-3 text-sm" key={schedule.id}>
        <div className="min-w-0 flex-1">
          <p className="font-medium">{schedule.agent_name ?? ""} · {describe(schedule)}</p>
          <p className="break-words text-xs text-star-dim">{schedule.instruction}</p>
          <p className="text-xs text-star-dim">{schedule.enabled ? `${text.nextRun}：${formatDate(schedule.next_run_at, true, lang)}` : text.disabled}{schedule.last_run_at ? ` · ${text.lastRun}：${formatDate(schedule.last_run_at, true, lang)}` : ""}</p>
        </div>
        {schedule.can_manage && <><button className="btn-secondary !px-3 !py-1.5" onClick={() => void toggleSchedule(schedule)}>{schedule.enabled ? text.disable : text.enable}</button><button className="text-xs text-danger" onClick={() => void removeSchedule(schedule)}>{text.remove}</button></>}
      </div>)}
    </section>}
    {data.runs.length === 0 && <p className="text-sm text-star-dim">{text.noRuns}</p>}
    {data.runs.map((run) => <article className="rounded-card border border-nexus-line p-3" key={run.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold">{run.connection_name}</p>
          <p className="text-xs text-star-dim">{text.requestedBy}：{run.created_by_name ?? ""} · {formatDate(run.created_at, true, lang)}{run.trigger && run.trigger !== "manual" ? ` · ${text.trigger[run.trigger] ?? run.trigger}` : ""}{run.attempts > 1 ? ` · ${text.attempts.replace("{count}", String(run.attempts))}` : ""}</p>
        </div>
        <span className={`badge ${STATUS_STYLE[run.status] ?? ""}`}>{run.delivery === "mailbox" && run.status === "sent" ? text.mailboxWaiting : text.status[run.status] ?? run.status}</span>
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
