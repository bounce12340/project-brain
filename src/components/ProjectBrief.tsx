import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { BRIEF_LIMITS } from "../brief-limits";
import { useLang } from "../i18n/LangContext";
import { headlineOutdated, type BriefProject } from "../project-brief";
import { healthState, type Health } from "../project-health";
import { ErrorBox, HealthBadge, HealthPicker } from "./UI";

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

/** 編輯一個專案的主管摘要。AI 只填進欄位，按「確認並儲存」才寫入。 */
export function ProjectBriefEditor({ project, draft, onSaved, onCancel }: { project: BriefProject; draft?: ProjectBriefDraft | null; onSaved(): void; onCancel?(): void }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const current = healthState(project.health, project.health_at);
  const [headline, setHeadline] = useState(project.headline ?? "");
  const [decision, setDecision] = useState(project.decision_needed ?? "");
  const [health, setHealth] = useState<Health | null>(current.level);
  const [busy, setBusy] = useState<"" | "draft" | "save">("");
  const [error, setError] = useState("");
  const apply = (value: ProjectBriefDraft) => { setHeadline(value.headline); setDecision(value.decision_needed); if (value.health) setHealth(value.health); };
  // 整理頁一次起草多個專案時，草稿從外面帶進來。
  useEffect(() => { if (draft) apply(draft); }, [draft]);
  const run = async (kind: "draft" | "save", work: () => Promise<void>) => {
    setBusy(kind); setError("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : text.failed); } finally { setBusy(""); }
  };
  const tooLong = [...headline].length > BRIEF_LIMITS.headline || [...decision].length > BRIEF_LIMITS.decision_needed;
  const save = () => run("save", async () => {
    await api(`/projects/${project.id}/brief`, { method: "PUT", body: JSON.stringify({ headline, decision_needed: decision, ...(health ? { health } : {}) }) });
    onSaved();
  });
  return <div className="space-y-3">
    {error && <ErrorBox message={error} />}
    <BriefField id={`headline-${project.id}`} label={text.headline} value={headline} limit={BRIEF_LIMITS.headline} placeholder={text.headlinePlaceholder} disabled={busy !== ""} onChange={setHeadline} />
    <BriefField id={`decision-${project.id}`} label={text.decision} value={decision} limit={BRIEF_LIMITS.decision_needed} placeholder={text.decisionPlaceholder} disabled={busy !== ""} onChange={setDecision} />
    <div><p className="label">{text.light}</p><HealthPicker value={health} onChange={setHealth} disabled={busy !== ""} /></div>
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn" disabled={busy !== "" || tooLong || !headline.trim()} onClick={() => void save()}>{busy === "save" ? text.saving : text.save}</button>
      <button type="button" className="btn-secondary" disabled={busy !== ""} onClick={() => void run("draft", async () => apply(await draftProjectBrief(project.id, lang)))}>{busy === "draft" ? text.drafting : text.draft}</button>
      {onCancel && <button type="button" className="btn-secondary" disabled={busy !== ""} onClick={onCancel}>{text.cancel}</button>}
    </div>
  </div>;
}

/** 專案頁最上方的主管摘要卡：看得到主管看到的那一句，有編輯權的人可以直接改。 */
export function ProjectBriefCard({ project, canEdit, reload }: { project: BriefProject; canEdit: boolean; reload(): void }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [editing, setEditing] = useState(false);
  const outdated = useMemo(() => canEdit && headlineOutdated(project), [canEdit, project]);
  if (!project.headline && !project.decision_needed && !canEdit) return null;
  return <section className="panel mb-6 border-l-4 !border-l-gold" aria-label={text.cardTitle}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-star-dim">{text.cardTitle}{project.headline_at ? ` · ${fill(text.updatedOn, { date: project.headline_at.slice(0, 10) })}` : ""}</p>
        {!editing && <><p className={`mt-1 text-lg font-bold ${project.headline ? "" : "text-star-dim"}`}>{project.headline ?? text.noHeadline}</p>
          {project.decision_needed && <p className="mt-2 text-sm"><span className="font-semibold text-danger">{text.decisions}：</span>{project.decision_needed}</p>}
          {canEdit && <p className={`mt-2 text-xs ${outdated ? "font-semibold text-warn" : "text-star-dim"}`}>{outdated ? text.outdated : text.cardHint}</p>}</>}
      </div>
      {!editing && <div className="flex items-center gap-3"><HealthBadge health={project.health} at={project.health_at} />{canEdit && <button type="button" className="btn-secondary !px-3 !py-1.5 text-sm" onClick={() => setEditing(true)}>{project.headline ? text.edit : text.fill}</button>}</div>}
    </div>
    {editing && <div className="mt-3"><ProjectBriefEditor project={project} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} /></div>}
  </section>;
}
