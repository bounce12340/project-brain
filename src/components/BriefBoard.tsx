import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, today } from "../api";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { useLang } from "../i18n/LangContext";
import { buildBriefBoard, nextKeyDate, QUIET_DAYS, shortDate, type BriefBucket, type BriefItem } from "../project-brief";
import { buildGlance } from "../project-glance";
import type { Project, ProjectDetail } from "../types";
import { ProjectGlance } from "./ProjectGlance";
import { ErrorBox, HealthBadge } from "./UI";

export interface BriefRegulation { id: string; brief_title: string; brief_impact: string | null; brief_action: string | null; entry_date: string }
const NEXT_STEPS = 3;
/** 預設收起的區塊：主管通常不需要看，但要知道有幾案。 */
const COLLAPSED: BriefBucket[] = ["quiet", "paused", "done"];

/**
 * 儀表板的主管版面：不用展開就看得到結論。順序是「需要您決定 → 需要注意 → 進行中」，
 * 其餘收成一行；點開專案先看接下來要做的事，完整紀錄再點一層。
 */
export function BriefBoard({ projects, regulations }: { projects: Project[]; regulations: { total: number; items: BriefRegulation[] } }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const board = useMemo(() => buildBriefBoard(projects), [projects]);
  const { sections } = board;
  return <div className="space-y-6">
    <section className={`panel ${board.decisions.length ? "border-danger" : ""}`} aria-label={text.decisions}>
      <h2 className={`font-bold ${board.decisions.length ? "text-danger" : ""}`}>{text.decisions}{board.decisions.length > 0 && <span className="ml-2 text-sm font-normal">{fill(text.count, { count: board.decisions.length })}</span>}</h2>
      {board.decisions.length ? <ul className="mt-3 space-y-3">{board.decisions.map((project) => <li key={project.id}>
        <Link className="font-semibold hover:text-psi" to={`/projects/${project.id}`}>{project.name}</Link><p className="mt-0.5">{project.decision_needed}</p>
      </li>)}</ul> : <p className="mt-1 text-sm text-star-dim">{text.noDecisions}</p>}
    </section>
    <BriefSection title={text.section.attention} items={sections.attention} empty={text.noAttention} />
    {sections.ongoing.length > 0 && <BriefSection title={text.section.ongoing} items={sections.ongoing} />}
    {regulations.total > 0 && <section className="panel" aria-label={text.regulations}>
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 className="font-bold">{text.regulations}</h2><Link className="text-sm font-semibold text-psi hover:text-star" to="/regwatch">{text.moreRegulations} →</Link></div>
      <ul className="mt-3 space-y-3">{regulations.items.map((item) => <li key={item.id}>
        <p className="font-semibold">{item.brief_title}</p>
        {item.brief_impact && <p className="text-sm">{item.brief_impact}</p>}
        {item.brief_action && <p className="text-sm text-star-dim">{text.action}：{item.brief_action}</p>}
      </li>)}</ul>
    </section>}
    {COLLAPSED.filter((bucket) => sections[bucket].length > 0).map((bucket) => <details className="panel" key={bucket}>
      <summary className="cursor-pointer font-bold">{fill(text.section[bucket], { days: QUIET_DAYS })}<span className="ml-2 text-sm font-normal text-star-dim">{fill(text.count, { count: sections[bucket].length })}</span></summary>
      <div className="mt-3"><BriefRows items={sections[bucket]} /></div>
    </details>)}
  </div>;
}

function BriefSection({ title, items, empty }: { title: string; items: BriefItem<Project>[]; empty?: string }) {
  const { lang } = useLang();
  return <section className="panel" aria-label={title}>
    <h2 className="mb-1 font-bold">{title}{items.length > 0 && <span className="ml-2 text-sm font-normal text-star-dim">{fill(BRIEF_TEXT[lang].count, { count: items.length })}</span>}</h2>
    {items.length ? <BriefRows items={items} /> : <p className="text-sm text-star-dim">{empty}</p>}
  </section>;
}

function BriefRows({ items }: { items: BriefItem<Project>[] }) {
  return <ul className="divide-y divide-nexus-line">{items.map((item) => <BriefRow item={item} key={item.project.id} />)}</ul>;
}

function BriefRow({ item }: { item: BriefItem<Project> }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [open, setOpen] = useState(false);
  const { project, children } = item;
  // 母專案自己沒標燈號、但子專案有狀況時，顯示那個子專案的燈號。
  const lit = [project, ...children].find((entry) => entry.health === item.light) ?? project;
  const next = nextKeyDate(project);
  const now = today();
  const late = next && next.date < now && project.progress < 100;
  return <li>
    <button type="button" className="block w-full py-3 text-left" aria-expanded={open} aria-controls={`brief-${project.id}`} onClick={() => setOpen(!open)}>
      <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-semibold text-star-dim"><span><span aria-hidden="true" className={`mr-1.5 inline-block transition-transform ${open ? "rotate-90" : ""}`}>▸</span>{project.visibility === "private" && "🔒 "}{project.name}</span>{item.light && <HealthBadge health={lit.health} at={lit.health_at} />}{children.length > 0 && <span className="text-xs font-normal">{fill(text.children, { count: children.length })}</span>}</span>
        {next && <span className={`whitespace-nowrap text-xs ${late ? "font-semibold text-danger" : "text-star-dim"}`}>{next.title ? text.next : text.target} <span className="font-semibold">{shortDate(next.date, now)}</span>{late && ` ${text.overdue}`}</span>}
      </span>
      <span className={`mt-1 block ${project.headline ? "font-serif text-base font-bold sm:text-lg" : "text-sm text-star-dim"}`}>{project.headline ?? text.noHeadline}</span>
    </button>
    {open && <div className="pb-4" id={`brief-${project.id}`}><BriefDetail project={project} subprojects={children} /></div>}
  </li>;
}

/** 點開後的第一層：需要決定的事、接下來三件事、子專案的結論；完整紀錄收在「看細節」。 */
function BriefDetail({ project, subprojects }: { project: Project; subprojects: Project[] }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState("");
  const [full, setFull] = useState(false);
  useEffect(() => {
    let alive = true;
    api<ProjectDetail>(`/projects/${project.id}?sections=core,updates`).then((value) => { if (alive) setDetail(value); }).catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : text.failed); });
    return () => { alive = false; };
  }, [project.id]);
  const now = today();
  const steps = useMemo(() => detail ? buildGlance(detail, now).upcoming.slice(0, NEXT_STEPS) : [], [detail, now]);
  const block = (title: string, content: ReactNode) => <div><h3 className="mb-1 text-sm font-bold text-gold-bright">{title}</h3>{content}</div>;
  return <div className="space-y-4 border-l-2 border-gold-dim pl-3 sm:pl-4">
    {error && <ErrorBox message={error} />}
    {project.decision_needed && block(text.decisions, <p className="text-sm">{project.decision_needed}</p>)}
    {subprojects.length > 0 && <ul className="space-y-2">{subprojects.map((child) => <li className="text-sm" key={child.id}>
      <span className="flex flex-wrap items-baseline gap-x-2"><Link className="font-semibold hover:text-psi" to={`/projects/${child.id}`}>{child.name}</Link><HealthBadge health={child.health} at={child.health_at} /><span className="text-xs text-star-dim">{fill(text.progress, { value: child.progress })}</span></span>
      {child.headline && <span className="block">{child.headline}</span>}
    </li>)}</ul>}
    {detail && block(text.nextSteps, steps.length ? <ul className="space-y-1 text-sm">{steps.map((step) => <li className="flex gap-3" key={step.id}><span className={`w-16 shrink-0 text-xs leading-5 ${step.days !== null && step.days < 0 ? "font-semibold text-danger" : "text-star-dim"}`}>{step.date ? shortDate(step.date, now) : "—"}</span><span className="min-w-0 break-words">{step.title}</span></li>)}</ul> : <p className="text-sm text-star-dim">{text.noNextSteps}</p>)}
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {project.progress > 0 && <span className="text-star-dim">{fill(text.progress, { value: project.progress })}</span>}
      <button type="button" className="font-semibold text-psi hover:text-star" aria-expanded={full} disabled={!detail} onClick={() => setFull(!full)}>{full ? text.hide : text.details}</button>
      <Link className="font-semibold text-psi hover:text-star" to={`/projects/${project.id}`}>{text.open} →</Link>
    </div>
    {full && detail && <ProjectGlance detail={detail} openLink={false} />}
  </div>;
}
