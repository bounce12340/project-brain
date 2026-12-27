import { useEffect, useRef, useState } from "react";
import { api, formatDate } from "../api";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { BRIEF_LIMITS } from "../brief-limits";
import { useLang, useT } from "../i18n/LangContext";
import { decisionStale, headlineOutdated, type BriefProject } from "../project-brief";
import { healthState, type Health } from "../project-health";
import { PHASE_LABEL, PROJECT_PHASES, type ProjectPhase } from "../project-phase";
import { PhaseSteps } from "./BriefViews";
import { ErrorBox, HealthBadge, HealthPicker, HEALTH_KEY } from "./UI";

export interface ProjectBriefDraft { headline: string; decision_needed: string; health: Health | null }
export const draftProjectBrief = (projectId: string, lang: string) => api<ProjectBriefDraft>("/ai/project-brief", { method: "POST", body: JSON.stringify({ project_id: projectId, lang }) });

/** 有字數上限的一行欄位；超過時提示，不直接截斷，免得貼上的字默默不見。 */
export function BriefField({ id, label, value, limit, placeholder, disabled, onChange }: { id: string; label: string; value: string; limit: number; placeholder: string; disabled?: boolean; onChange(value: string): void }) {
  const { lang } = useLang();
  const length = [...value].length;
  return <div>
    <label className="label" htmlFor={id}>{label}</label>
    <textarea id={id} className="min-h-16 w-full" rows={2} placeholder={placeholder} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
    <p className={`mt-1 text-xs ${length > limit ? "font-semibold text-danger" : "text-star-dim"}`}>{length > limit ? fill(BRIEF_TEXT[lang].tooLong, { limit }) : `${length}/${limit}`}</p>
  </div>;
}

/**
 * 編輯一個專案的主管摘要。AI 只填進欄位，按「確認並儲存」才寫入。
 * 燈號只有使用者自己選了才會送出：過期的燈號跟著存一次會變成「重新確認順利」，停滯的專案就不再被提醒，
 * 也可能把同事剛改的燈號蓋回去。AI 的燈號只當建議，要按「採用」。
 */
export function ProjectBriefEditor({ project, draft, onSaved, onCancel }: { project: BriefProject; draft?: ProjectBriefDraft | null; onSaved(): void; onCancel?(): void }) {
  const { lang } = useLang();
  const t = useT();
  const text = BRIEF_TEXT[lang];
  const stored = healthState(project.health, project.health_at);
  const currentLight = stored.stale ? null : stored.level;
  const [headline, setHeadline] = useState(project.headline ?? "");
  const [decision, setDecision] = useState(project.decision_needed ?? "");
  const [phase, setPhase] = useState<ProjectPhase | "">(project.phase ?? "");
  const [picked, setPicked] = useState<Health | null | undefined>(undefined);
  const [suggested, setSuggested] = useState<Health | null>(null);
  const light = picked === undefined ? currentLight : picked;
  // 使用者動過欄位之後，外面帶進來的批次草稿就不能再蓋掉他打的字。
  const dirty = useRef(false);
  const edit = <T,>(set: (value: T) => void) => (value: T) => { dirty.current = true; set(value); };
  const [busy, setBusy] = useState<"" | "draft" | "save">("");
  const [error, setError] = useState("");
  const apply = (value: ProjectBriefDraft) => { setHeadline(value.headline); setDecision(value.decision_needed); setSuggested(value.health); };
  // 整理頁一次起草多個專案時，草稿從外面帶進來。
  useEffect(() => { if (draft && !dirty.current) apply(draft); }, [draft]);
  const run = async (kind: "draft" | "save", work: () => Promise<void>) => {
    setBusy(kind); setError("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : text.failed); } finally { setBusy(""); }
  };
  const tooLong = [...headline].length > BRIEF_LIMITS.headline || [...decision].length > BRIEF_LIMITS.decision_needed;
  // 結論必填；只有「還沒寫過結論、只想改待決定事項或階段」時可以留空，這時不送結論。
  const phaseChanged = phase !== (project.phase ?? "");
  const decisionOnly = !headline.trim() && !project.headline && (decision.trim() !== (project.decision_needed ?? "") || phaseChanged);
  const save = () => run("save", async () => {
    await api(`/projects/${project.id}/brief`, { method: "PUT", body: JSON.stringify({ ...(decisionOnly ? {} : { headline }), decision_needed: decision, ...(phaseChanged ? { phase } : {}), ...(picked && picked !== currentLight ? { health: picked } : {}) }) });
    dirty.current = false; setPicked(undefined); setSuggested(null);
    onSaved();
  });
  return <div className="space-y-3">
    {error && <ErrorBox message={error} />}
    <BriefField id={`headline-${project.id}`} label={text.headline} value={headline} limit={BRIEF_LIMITS.headline} placeholder={text.headlinePlaceholder} disabled={busy !== ""} onChange={edit(setHeadline)} />
    <BriefField id={`decision-${project.id}`} label={text.decision} value={decision} limit={BRIEF_LIMITS.decision_needed} placeholder={text.decisionPlaceholder} disabled={busy !== ""} onChange={edit(setDecision)} />
    <div><p className="label">{text.light}</p><HealthPicker value={light} onChange={edit(setPicked)} disabled={busy !== ""} />
      <p className="mt-1 text-xs text-star-dim">{stored.stale && stored.level ? fill(text.lightStale, { light: t(HEALTH_KEY[stored.level]) }) : text.lightHint}</p>
      {suggested && suggested !== light && <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">{fill(text.lightSuggestion, { light: t(HEALTH_KEY[suggested]) })}<button type="button" className="font-semibold text-psi hover:text-star" disabled={busy !== ""} onClick={() => edit(setPicked)(suggested)}>{text.applyLight}</button></p>}
    </div>
    <div><label className="label" htmlFor={`phase-${project.id}`}>{text.phase}</label><select id={`phase-${project.id}`} aria-label={text.phase} value={phase} disabled={busy !== ""} onChange={(event) => edit(setPhase)(event.target.value as ProjectPhase | "")}><option value="">{text.phaseNone}</option>{PROJECT_PHASES.map((value) => <option value={value} key={value}>{PHASE_LABEL[lang][value]}</option>)}</select></div>
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn" disabled={busy !== "" || tooLong || (!headline.trim() && !decisionOnly)} onClick={() => void save()}>{busy === "save" ? text.saving : text.save}</button>
      <button type="button" className="btn-secondary" disabled={busy !== ""} onClick={() => void run("draft", async () => { const value = await draftProjectBrief(project.id, lang); dirty.current = true; apply(value); })}>{busy === "draft" ? text.drafting : text.draft}</button>
      {onCancel && <button type="button" className="btn-secondary" disabled={busy !== ""} onClick={onCancel}>{text.cancel}</button>}
    </div>
  </div>;
}

/** 專案頁最上方的主管摘要卡：看得到主管看到的那一句，有編輯權的人可以直接改。 */
export function ProjectBriefCard({ project, canEdit, reload }: { project: BriefProject; canEdit: boolean; reload(): void }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const outdated = headlineOutdated(project);
  const openTooLong = decisionStale(project);
  // 內容不變、只重新確認日期；不送燈號。
  const stillRight = async () => {
    setConfirming(true); setError("");
    try {
      await api(`/projects/${project.id}/brief`, { method: "PUT", body: JSON.stringify({ ...(project.headline ? { headline: project.headline } : {}), ...(project.decision_needed ? { decision_needed: project.decision_needed } : {}) }) });
      reload();
    } catch (cause) { setError(cause instanceof Error ? cause.message : text.failed); } finally { setConfirming(false); }
  };
  if (!project.headline && !project.decision_needed && !project.phase && !canEdit) return null;
  return <section className="panel mb-6 border-l-4 !border-l-gold" aria-label={text.cardTitle}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      {/* 基準寬度讓按鈕在手機上換到下一行，不會把結論擠成窄窄一欄。 */}
      <div className="min-w-0 grow basis-72">
        <p className="text-xs text-star-dim">{text.cardTitle}{project.headline_at ? ` · ${fill(text.updatedOn, { date: formatDate(project.headline_at, false, lang) })}` : ""}</p>
        {!editing && <><p className={`mt-1 text-lg font-bold ${project.headline ? "" : "text-star-dim"}`}>{project.headline ?? text.noHeadline}</p>
          <PhaseSteps phase={project.phase} />
          {project.decision_needed && <p className="mt-2 text-sm"><span className="font-semibold text-danger">{text.decisions}：</span>{project.decision_needed}</p>}
          {outdated && <p className="mt-2 text-xs font-semibold text-warn">{canEdit ? text.outdated : text.outdatedReader}</p>}
          {canEdit && openTooLong && <p className="mt-2 text-xs font-semibold text-warn">{text.decisionStale}</p>}
          {canEdit && !outdated && !openTooLong && <p className="mt-2 text-xs text-star-dim">{text.cardHint}</p>}
          {error && <ErrorBox message={error} />}</>}
      </div>
      {!editing && <div className="flex flex-wrap items-center gap-3"><HealthBadge health={project.health} at={project.health_at} />{canEdit && (outdated || openTooLong) && <button type="button" className="btn-secondary !px-3 !py-1.5 text-sm" disabled={confirming} onClick={() => void stillRight()}>{text.stillRight}</button>}{canEdit && <button type="button" className="btn-secondary !px-3 !py-1.5 text-sm" onClick={() => setEditing(true)}>{project.headline ? text.edit : text.fill}</button>}</div>}
    </div>
    {editing && <div className="mt-3"><ProjectBriefEditor project={project} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} /></div>}
  </section>;
}
