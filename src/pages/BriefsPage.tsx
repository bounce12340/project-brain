import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useAuth } from "../auth";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { draftProjectBrief, ProjectBriefEditor, type ProjectBriefDraft } from "../components/ProjectBrief";
import { RegBriefEditor, RegDetails } from "../components/RegBrief";
import { Empty, ErrorBox, HealthBadge, Loading, PageHeader } from "../components/UI";
import { useLang } from "../i18n/LangContext";
import { ongoingOnly } from "../project-archive";
import { briefNeedsReview, canPrepareBrief } from "../project-brief";
import type { Project, RegEntry } from "../types";

/** 一次同時起草幾個專案：太多會讓語言模型排隊逾時。 */
const DRAFT_CONCURRENCY = 2;

/** 還沒寫結論、要重新確認、不用處理的三堆；每個專案剛好在其中一堆，分頁上的數字才會和內容一致。例行作業平常收起來，不必寫結論。 */
function briefQueues(projects: Project[]) {
  const missing = projects.filter((project) => !project.headline && !project.routine);
  const outdated = projects.filter((project) => !missing.includes(project) && briefNeedsReview(project));
  return { missing, outdated, ready: projects.filter((project) => !missing.includes(project) && !outdated.includes(project)) };
}

/** 整理主管摘要：把還沒有結論的專案、還沒確認的法規集中在一頁，AI 起草、逐則確認。 */
export function BriefsPage() {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [regs, setRegs] = useState<{ entries: RegEntry[]; count: number; can_manage: boolean } | null>(null);
  const [error, setError] = useState("");
  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : text.failed);
  const loadProjects = () => api<{ projects: Project[] }>("/projects").then((result) => setProjects(result.projects)).catch(fail);
  const loadRegs = () => api<{ entries: RegEntry[]; unbriefed_count: number; can_manage: boolean }>("/regwatch?view=unbriefed").then((result) => setRegs({ entries: result.can_manage ? result.entries : [], count: result.unbriefed_count, can_manage: result.can_manage })).catch(fail);
  useEffect(() => { void loadProjects(); void loadRegs(); }, []);
  const editable = useMemo(() => ongoingOnly(projects ?? []).filter((project) => project.progress < 100 && canPrepareBrief(project, user)), [projects, user]);
  const { missing, outdated } = briefQueues(editable);
  const pending = [...missing, ...outdated];
  const tab = params.get("tab") === "regulations" && regs?.can_manage ? "regulations" : "projects";
  if (!projects || !regs) return error ? <ErrorBox message={error} /> : <Loading />;
  const tabs = [["projects", fill(text.tabProjects, { count: pending.length })], ...(regs.can_manage ? [["regulations", fill(text.tabRegulations, { count: regs.count })]] : [])];
  return <><PageHeader title={text.pageTitle} description={text.pageDescription} />
    {error && <ErrorBox message={error} />}
    <div className="project-tabs mb-5 flex items-end gap-1 px-1">{tabs.map(([key, label]) => <button key={key} type="button" className={`folder-tab ${tab === key ? "is-active" : ""}`} aria-current={tab === key ? "page" : undefined} onClick={() => setParams(key === "projects" ? {} : { tab: key }, { replace: true })}>{label}</button>)}</div>
    {tab === "projects" ? <ProjectBriefs projects={editable} onSaved={loadProjects} /> : <RegulationBriefs entries={regs.entries} projects={projects} onSaved={loadRegs} />}
  </>;
}

function ProjectBriefs({ projects, onSaved }: { projects: Project[]; onSaved(): Promise<void> }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [drafts, setDrafts] = useState<Record<string, ProjectBriefDraft>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [showReady, setShowReady] = useState(false);
  const [error, setError] = useState("");
  const stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);
  // 批次起草期間使用者可能已經自己存了某一案，那一案就不再起草，也不把草稿塞回去。
  const saved = useRef(new Set<string>());
  const { missing, outdated, ready } = briefQueues(projects);
  const toDraft = missing.filter((project) => !drafts[project.id]);
  const draftAll = async () => {
    // 只需要記得這一輪期間存過的；名單每次都從還沒有結論的重新算。
    saved.current.clear();
    stop.current = false; setError(""); setProgress({ done: 0, total: toDraft.length });
    const queue = [...toDraft];
    const worker = async () => {
      for (let next = queue.shift(); next && !stop.current; next = queue.shift()) {
        const { id, name } = next;
        if (!saved.current.has(id)) try { const draft = await draftProjectBrief(id, lang); if (!saved.current.has(id)) setDrafts((current) => ({ ...current, [id]: draft })); } catch (cause) { setError(`${name}：${cause instanceof Error ? cause.message : text.failed}`); }
        setProgress((current) => current && { ...current, done: current.done + 1 });
      }
    };
    await Promise.all(Array.from({ length: DRAFT_CONCURRENCY }, worker));
    setProgress(null);
  };
  const card = (project: Project, label: string, tone: string) => <article className="panel" key={project.id}>
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2"><h2 className="font-bold"><Link className="hover:text-psi" to={`/projects/${project.id}`}>{project.name}</Link></h2><span className="flex items-center gap-3"><HealthBadge health={project.health} at={project.health_at} /><span className={`text-xs font-semibold ${tone}`}>{label}</span></span></div>
    <ProjectBriefEditor project={project} draft={drafts[project.id]} onSaved={() => { saved.current.add(project.id); setDrafts(({ [project.id]: _saved, ...rest }) => rest); void onSaved(); }} />
  </article>;
  return <div className="space-y-4">
    {error && <ErrorBox message={error} />}
    {(toDraft.length > 0 || progress) && <div className="flex flex-wrap items-center gap-3"><button type="button" className="btn" disabled={progress !== null} onClick={() => void draftAll()}>{progress ? fill(text.draftingAll, progress) : fill(text.draftAll, { count: toDraft.length })}</button>{progress && <button type="button" className="btn-secondary" onClick={() => { stop.current = true; }}>{text.stop}</button>}</div>}
    {missing.map((project) => card(project, text.needHeadline, "text-danger"))}
    {outdated.map((project) => card(project, text.hasUpdate, "text-warn"))}
    {!missing.length && !outdated.length && <Empty>{text.projectsDone}</Empty>}
    {ready.length > 0 && <label className="flex cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={showReady} onChange={(event) => setShowReady(event.target.checked)} />{fill(text.showReady, { count: ready.length })}</label>}
    {showReady && ready.map((project) => card(project, project.headline ? text.ready : text.routineReady, project.headline ? "text-ok" : "text-star-dim"))}
  </div>;
}

function RegulationBriefs({ entries, projects, onSaved }: { entries: RegEntry[]; projects: Project[]; onSaved(): Promise<void> }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const choices = useMemo(() => ongoingOnly(projects).map(({ id, name }) => ({ id, name })), [projects]);
  if (!entries.length) return <Empty>{text.regulationsDone}</Empty>;
  return <div className="space-y-4">{entries.map((entry) => <article className="panel" key={entry.id}>
    <p className="text-xs text-star-dim">{entry.product_line} · {entry.entry_date}{!!entry.brief_confirmed && entry.brief_stale_at && <span className="ml-2 font-semibold text-warn">{text.regStale}</span>}</p>
    <h2 className="mb-3 mt-1 text-sm">{entry.title}</h2>
    <RegBriefEditor entry={entry} projects={choices} onSaved={() => void onSaved()} />
    {entry.key_points && <details className="mt-4"><summary className="cursor-pointer text-sm font-semibold text-psi">{text.readOriginal}</summary><div className="mt-3"><RegDetails entry={entry} /></div></details>}
  </article>)}</div>;
}
