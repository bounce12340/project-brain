import { lazy, Suspense, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { BRIEF_LIMITS, IMPACT_LEVELS, type ImpactLevel } from "../brief-limits";
import { useLang, useT } from "../i18n/LangContext";
import type { RegEntry } from "../types";
import { BriefField } from "./ProjectBrief";
import { Empty, ErrorBox, Loading, Markdown } from "./UI";

const RichMarkdown = lazy(() => import("./RichMarkdown"));

const LEVEL_DOT: Record<ImpactLevel, string> = { action: "bg-danger", watch: "bg-warn", info: "bg-star-dim" };
const LEVEL_TEXT: Record<ImpactLevel, string> = { action: "text-danger", watch: "text-warn", info: "text-star-dim" };

/** 分級：圓點＋文字，不只靠顏色。 */
export function ImpactBadge({ level }: { level?: ImpactLevel | null }) {
  const { lang } = useLang();
  if (!level) return null;
  return <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold ${LEVEL_TEXT[level]}`}><span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${LEVEL_DOT[level]}`} />{BRIEF_TEXT[lang].level[level]}</span>;
}

/** 影響、要做的事、相關專案；標題由外層顯示。 */
export function RegBriefBody({ entry }: { entry: RegEntry }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  return <>
    {!!entry.brief_confirmed && entry.brief_stale_at && <span className="mt-0.5 block text-xs text-warn">{text.regStale}</span>}
    {entry.brief_impact && <span className="mt-1 block text-sm">{entry.brief_impact}</span>}
    {entry.brief_action && <span className="mt-0.5 block text-sm"><span className="font-semibold">{text.action}：</span>{entry.brief_action}</span>}
  </>;
}

export function RegProjects({ entry }: { entry: RegEntry }) {
  const { lang } = useLang();
  if (!entry.projects?.length) return null;
  return <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-star-dim">{BRIEF_TEXT[lang].related}：{entry.projects.map((project) => <Link className="font-semibold text-psi hover:text-star" to={`/projects/${project.id}`} key={project.id}>{project.name}</Link>)}</p>;
}

/** 完整整理、來源與附件；預設收著，想深入的人才點開。 */
export function RegDetails({ entry }: { entry: RegEntry }) {
  const t = useT();
  return <div>
    {entry.key_points ? <div className="text-star-dim"><Suspense fallback={<Markdown content={entry.key_points} className="space-y-1 text-sm leading-7" />}><RichMarkdown content={entry.key_points} /></Suspense></div> : <p className="text-sm text-star-dim">{t("regwatch.noPoints")}</p>}
    <div className="mt-3 flex flex-wrap gap-4">
      {entry.link && /^https?:\/\//i.test(entry.link) && <a className="text-sm text-psi underline" href={entry.link} target="_blank" rel="noreferrer">{t("regwatch.openSource")}</a>}
      {entry.files.map((file) => <a className="text-sm text-psi underline" href={`/api/files/${file.id}/download`} key={file.id}>{t("regwatch.downloadNamedSource", { name: file.filename })}</a>)}
    </div>
  </div>;
}

interface KeyPage { entries: RegEntry[]; total_pages: number; unorganized_count?: number }

/** 重點清單每頁 50 則；全部取回來再分區，否則標題上的則數不對，後面的也看不到。 */
async function loadKeyRegulations(): Promise<{ entries: RegEntry[]; unorganized: number }> {
  const first = await api<KeyPage>("/regwatch?view=key");
  const byId = new Map(first.entries.map((entry) => [entry.id, entry]));
  for (let page = 2; page <= first.total_pages; page += 1) for (const entry of (await api<KeyPage>(`/regwatch?view=key&page=${page}`)).entries) byId.set(entry.id, entry);
  return { entries: [...byId.values()], unorganized: first.unorganized_count ?? 0 };
}

/**
 * 法規「重點」清單：不點開就看得到結論；點開先看公文名稱與相關專案，完整整理再點一層。
 * onEmpty 只在自動進到這一頁時給：還沒有任何重點就切到「全部」。使用者自己點過來的，留在這裡說明是空的。
 */
export function KeyRegulations({ onEmpty }: { onEmpty?(): void }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [entries, setEntries] = useState<RegEntry[] | null>(null);
  const [unorganized, setUnorganized] = useState(0);
  const [open, setOpen] = useState("");
  const [details, setDetails] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    loadKeyRegulations().then((result) => { if (!alive) return; if (!result.entries.length && onEmpty) { onEmpty(); return; } setUnorganized(result.unorganized); setEntries(result.entries); }).catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : text.failed); });
    return () => { alive = false; };
  }, []);
  if (error) return <ErrorBox message={error} />;
  if (!entries) return <Loading />;
  return <div className="space-y-6">
    <p className="text-sm text-star-dim">{text.keyIntro}{unorganized > 0 && <span className="ml-1 font-semibold text-warn">{fill(text.unorganized, { count: unorganized })}</span>}</p>
    {(["action", "watch"] as const).map((level) => {
      const items = entries.filter((entry) => entry.impact_level === level);
      return items.length > 0 && <section className="panel" aria-label={text.level[level]} key={level}>
        <h2 className="flex items-center font-bold"><span aria-hidden="true" className={`mr-2 inline-block h-3 w-3 rounded-full ${LEVEL_DOT[level]}`} />{text.level[level]}<span className="ml-2 text-sm font-normal text-star-dim">{items.length}</span></h2>
        <ul className="divide-y divide-nexus-line">{items.map((entry) => <li key={entry.id}>
          <button type="button" className="block w-full py-3 text-left" aria-expanded={open === entry.id} aria-controls={`reg-${entry.id}`} onClick={() => { setOpen(open === entry.id ? "" : entry.id); setDetails(""); }}>
            <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"><span className="font-serif text-base font-bold sm:text-lg"><span aria-hidden="true" className={`mr-1.5 inline-block font-sans text-star-dim transition-transform ${open === entry.id ? "rotate-90" : ""}`}>▸</span>{entry.brief_title}</span><span className="text-xs text-star-dim">{entry.product_line} · {entry.entry_date}</span></span>
            <RegBriefBody entry={entry} />
          </button>
          {open === entry.id && <div className="mb-4 border-l-2 border-gold-dim pl-3 sm:pl-4" id={`reg-${entry.id}`}>
            <p className="text-xs text-star-dim">{text.official}</p><p className="text-sm">{entry.title}</p>
            <RegProjects entry={entry} />
            <button type="button" className="mt-3 text-sm font-semibold text-psi hover:text-star" aria-expanded={details === entry.id} onClick={() => setDetails(details === entry.id ? "" : entry.id)}>{details === entry.id ? text.hide : text.regDetails}</button>
            {details === entry.id && <div className="mt-3"><RegDetails entry={entry} /></div>}
          </div>}
        </li>)}</ul>
      </section>;
    })}
    {!entries.length && <Empty>{text.keyEmpty}</Empty>}
  </div>;
}

interface RegDraft { brief_title: string; impact_level: ImpactLevel; brief_impact: string | null; brief_action: string | null; project_ids: string[] }

/** 確認或修改一則法規的主管摘要。存檔就是確認，之後全公司看得到。 */
export function RegBriefEditor({ entry, projects, onSaved, onCancel }: { entry: RegEntry; projects: Array<{ id: string; name: string }>; onSaved(): void; onCancel?(): void }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [title, setTitle] = useState(entry.brief_title ?? "");
  const [impact, setImpact] = useState(entry.brief_impact ?? "");
  const [action, setAction] = useState(entry.brief_action ?? "");
  const [level, setLevel] = useState<ImpactLevel | null>(entry.impact_level ?? null);
  const [linked, setLinked] = useState<string[]>((entry.projects ?? []).map((project) => project.id));
  const [busy, setBusy] = useState<"" | "draft" | "save">("");
  const [error, setError] = useState("");
  const names = new Map([...(entry.projects ?? []), ...projects].map((project) => [project.id, project.name]));
  const run = async (kind: "draft" | "save", work: () => Promise<void>) => {
    setBusy(kind); setError("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : text.failed); } finally { setBusy(""); }
  };
  const tooLong = [...title].length > BRIEF_LIMITS.brief_title || [...impact].length > BRIEF_LIMITS.brief_impact || [...action].length > BRIEF_LIMITS.brief_action;
  const redraft = () => run("draft", async () => {
    const draft = await api<RegDraft>("/ai/reg-brief", { method: "POST", body: JSON.stringify({ entry_id: entry.id }) });
    setTitle(draft.brief_title); setImpact(draft.brief_impact ?? ""); setAction(draft.brief_action ?? ""); setLevel(draft.impact_level); setLinked(draft.project_ids);
  });
  const save = () => run("save", async () => {
    await api(`/regwatch/${entry.id}/brief`, { method: "PUT", body: JSON.stringify({ brief_title: title, impact_level: level, brief_impact: impact, brief_action: action, project_ids: linked }) });
    onSaved();
  });
  const disabled = busy !== "";
  return <div className="space-y-3">
    {error && <ErrorBox message={error} />}
    <BriefField id={`reg-title-${entry.id}`} label={text.briefTitle} value={title} limit={BRIEF_LIMITS.brief_title} placeholder={text.briefTitlePlaceholder} disabled={disabled} onChange={setTitle} />
    <div><p className="label">{text.levelLabel}</p><div role="radiogroup" aria-label={text.levelLabel} className="flex flex-wrap gap-2">{IMPACT_LEVELS.map((value) => <button key={value} type="button" role="radio" aria-checked={level === value} disabled={disabled} className={`inline-flex items-center gap-1.5 rounded-control border px-3 py-1.5 text-sm ${level === value ? `border-current bg-nexus-raised font-semibold ${LEVEL_TEXT[value]}` : "border-nexus-line text-star-dim hover:text-star"}`} onClick={() => setLevel(value)}><span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${LEVEL_DOT[value]}`} />{text.level[value]}</button>)}</div><p className="mt-1 text-xs text-star-dim">{text.levelHint}</p></div>
    <BriefField id={`reg-impact-${entry.id}`} label={text.impactLabel} value={impact} limit={BRIEF_LIMITS.brief_impact} placeholder={text.impactPlaceholder} disabled={disabled} onChange={setImpact} />
    <BriefField id={`reg-action-${entry.id}`} label={text.actionLabel} value={action} limit={BRIEF_LIMITS.brief_action} placeholder={text.actionPlaceholder} disabled={disabled} onChange={setAction} />
    <div><label className="label" htmlFor={`reg-projects-${entry.id}`}>{text.related}</label>
      {linked.length > 0 && <ul className="mb-2 flex flex-wrap gap-2">{linked.map((id) => <li className="badge inline-flex items-center gap-2" key={id}>{names.get(id) ?? id}<button type="button" className="!min-h-0 !min-w-0 px-1 text-danger" disabled={disabled} aria-label={text.removeProject.replace("{name}", names.get(id) ?? "")} onClick={() => setLinked(linked.filter((value) => value !== id))}>✕</button></li>)}</ul>}
      <select id={`reg-projects-${entry.id}`} className="w-full" value="" disabled={disabled} onChange={(event) => { if (event.target.value) setLinked([...linked, event.target.value]); }}><option value="">{text.addProject}</option>{projects.filter((project) => !linked.includes(project.id)).map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}</select>
    </div>
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn" disabled={disabled || tooLong || !title.trim() || !level} onClick={() => void save()}>{busy === "save" ? text.saving : text.save}</button>
      <button type="button" className="btn-secondary" disabled={disabled} onClick={() => void redraft()}>{busy === "draft" ? text.drafting : entry.brief_title ? text.redraft : text.draft}</button>
      {onCancel && <button type="button" className="btn-secondary" disabled={disabled} onClick={onCancel}>{text.cancel}</button>}
    </div>
  </div>;
}
