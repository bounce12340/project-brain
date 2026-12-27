import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, today } from "../api";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { useLang } from "../i18n/LangContext";
import { BRIEF_LAYOUTS, buildBriefBoard, childHeadline, daysUntil, DUE_SOON_DAYS, groupByProduct, headlineOutdated, isLate, missingHeadlines, nextKeyDate, progressKnown, QUIET_DAYS, QUIET_DUE_DAYS, readBriefLayout, shortDate, writeBriefLayout, type BriefBucket, type BriefItem, type BriefLayout, type ProjectChange } from "../project-brief";
import { buildGlance, localDay } from "../project-glance";
import type { Project, ProjectDetail } from "../types";
import { KeyDates, PhaseSteps, RecentChanges } from "./BriefViews";
import { ProjectGlance } from "./ProjectGlance";
import { ErrorBox, HealthBadge } from "./UI";

export interface BriefRegulation { id: string; brief_title: string; brief_impact: string | null; brief_action: string | null; entry_date: string; brief_stale_at?: string | null }
const NEXT_STEPS = 3;
/** 預設收起的區塊：主管通常不需要看，但要知道有幾案。 */
const COLLAPSED: BriefBucket[] = ["quiet", "routine", "paused", "done"];

/**
 * 儀表板的主管版面：不用展開就看得到結論。順序是「需要主管決定 → 需要注意 → 進行中」，
 * 其餘收成一行；點開專案先看接下來要做的事，完整紀錄再點一層。
 * hiddenDecisions：被組別或「只看我負責的」篩掉的待決定事項數，免得篩選後看起來像沒有。
 */
export function BriefBoard({ projects, changedProjects = projects, changes = [], milestones = [], hiddenDecisions = 0, regulations }: { projects: Project[]; changedProjects?: Project[]; changes?: ProjectChange[]; milestones?: Array<{ project_id: string; title: string; due_date: string }>; hiddenDecisions?: number; regulations: { total: number; items: BriefRegulation[] } }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const board = useMemo(() => buildBriefBoard(projects), [projects]);
  const { sections } = board;
  const missing = missingHeadlines(board);
  const now = today();
  const [layout, setLayout] = useState<BriefLayout>(readBriefLayout);
  const products = useMemo(() => layout === "product" ? groupByProduct(board) : [], [board, layout]);
  const chooseLayout = (value: BriefLayout) => { setLayout(value); writeBriefLayout(value); };
  return <div className="space-y-6">
    <section className={`panel ${board.decisions.length ? "border-danger" : ""}`} aria-label={text.decisions}>
      <h2 className={`font-bold ${board.decisions.length ? "text-danger" : ""}`}>{text.decisions}{board.decisions.length > 0 && <span className="ml-2 text-sm font-normal">{fill(text.count, { count: board.decisions.length })}</span>}</h2>
      {board.decisions.length ? <ul className="mt-3 space-y-3">{board.decisions.map((project) => <li key={project.id}>
        <Link className="font-semibold hover:text-psi" to={`/projects/${project.id}`}>{project.name}</Link><p className="mt-0.5">{project.decision_needed}{project.decision_at && <span className="ml-2 whitespace-nowrap text-xs text-star-dim">{fill(text.decisionAsOf, { date: shortDate(localDay(project.decision_at)!, now) })}</span>}</p>
      </li>)}</ul> : <p className="mt-1 text-sm text-star-dim">{text.noDecisions}{missing > 0 && ` ${fill(text.missingNote, { count: missing })}`}</p>}
      {hiddenDecisions > 0 && <p className="mt-2 text-sm font-semibold text-warn">{fill(text.hiddenDecisions, { count: hiddenDecisions })}</p>}
    </section>
    {(projects.length > 0 || changes.length > 0) && <RecentChanges changes={changes} projects={changedProjects} />}
    {projects.length > 0 && <div role="group" aria-label={text.layoutLabel} className="project-tabs flex items-end gap-1 px-1">{BRIEF_LAYOUTS.map((value) => <button key={value} type="button" aria-pressed={layout === value} className={`folder-tab ${layout === value ? "is-active" : ""}`} onClick={() => chooseLayout(value)}>{text.layout[value]}</button>)}</div>}
    {layout === "dates" && projects.length > 0 && <KeyDates projects={projects} milestones={milestones} />}
    {layout === "product" && projects.length > 0 && (products.length ? products.map((group) => <section className="panel print-flow" aria-label={group.product || text.noProduct} key={group.product}>
      <h2 className="mb-1 flex flex-wrap items-baseline gap-x-3 font-bold">{group.product || text.noProduct}{group.lit && <HealthBadge health={group.lit.health} at={group.lit.health_at} />}<span className="text-sm font-normal text-star-dim">{fill(text.count, { count: group.items.length })}</span></h2>
      <BriefRows items={group.items} />
    </section>) : <section className="panel"><p className="text-sm text-star-dim">{text.noProductItems}</p></section>)}
    {/* 篩選後沒有專案時不寫「目前沒有有風險的專案」，那只是沒東西可看。 */}
    {layout === "state" && projects.length > 0 && <BriefSection title={text.section.attention} items={sections.attention} empty={text.noAttention} />}
    {layout === "state" && sections.ongoing.length > 0 && <BriefSection title={text.section.ongoing} items={sections.ongoing} />}
    {regulations.total > 0 && <section className="panel" aria-label={text.regulations}>
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 className="font-bold">{text.regulations}<span className="ml-2 text-sm font-normal text-star-dim">{fill(regulations.total > regulations.items.length ? text.regulationsShown : text.regulationsTotal, { total: regulations.total, shown: regulations.items.length })}</span></h2><Link className="text-sm font-semibold text-psi hover:text-star" to="/regwatch">{text.moreRegulations} →</Link></div>
      <ul className="mt-3 space-y-3">{regulations.items.map((item) => <li key={item.id}>
        <p className="font-semibold">{item.brief_title}</p>
        {item.brief_stale_at && <p className="text-xs text-warn">{text.regStale}</p>}
        {item.brief_impact && <p className="text-sm">{item.brief_impact}</p>}
        {item.brief_action && <p className="text-sm text-star-dim">{text.action}：{item.brief_action}</p>}
      </li>)}</ul>
    </section>}
    {layout === "state" && COLLAPSED.filter((bucket) => sections[bucket].length > 0).map((bucket) => <details className="panel" key={bucket}>
      <summary className="cursor-pointer font-bold">{fill(text.section[bucket], { days: QUIET_DAYS })}<span className="ml-2 text-sm font-normal text-star-dim">{fill(text.count, { count: sections[bucket].length })}</span></summary>
      <div className="mt-3"><BriefRows items={sections[bucket]} /></div>
    </details>)}
  </div>;
}

function BriefSection({ title, items, empty }: { title: string; items: BriefItem<Project>[]; empty?: string }) {
  const { lang } = useLang();
  return <section className="panel print-flow" aria-label={title}>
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
  const { lit, keyDate: next } = item;
  const now = today();
  const late = next && isLate(next.project, now);
  const left = next && !late && next.project.status !== "paused" && next.project.progress < 100 ? daysUntil(next.date, now) : null;
  // 很久沒更新的（收在「超過 21 天沒更新」裡的不用再寫一次）說明為什麼出現在這裡。
  const idle = item.idle && (item.overdue || item.dueSoon || item.light === "off_track" || item.light === "at_risk");
  // 燈號、日期、結論來自子專案時都標出是哪一個，免得和母專案的那一句對不起來。
  const from = childHeadline(item);
  return <li>
    <button type="button" className="print-keep block w-full py-3 text-left" aria-expanded={open} aria-controls={`brief-${project.id}`} onClick={() => setOpen(!open)}>
      <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-semibold text-star-dim"><span><span aria-hidden="true" className={`mr-1.5 inline-block transition-transform ${open ? "rotate-90" : ""}`}>▸</span>{project.visibility === "private" && "🔒 "}{project.name}</span>{lit && <span className="inline-flex items-baseline gap-1"><HealthBadge health={lit.health} at={lit.health_at} />{lit.id !== project.id && <span className="text-xs font-normal">（{lit.name}）</span>}</span>}{children.length > 0 && <span className="text-xs font-normal">{fill(text.children, { count: children.length })}</span>}</span>
        {next && <span className={`text-xs ${late ? "font-semibold text-danger" : "text-star-dim"}`}>{next.project.id !== project.id && `${next.project.name}：`}{next.title ? text.next : text.target} <span className="font-semibold">{shortDate(next.date, now)}</span>{late && ` ${text.overdue}`}{left !== null && left <= (idle ? QUIET_DUE_DAYS : DUE_SOON_DAYS) && <span className="font-semibold text-warn"> {left ? fill(text.daysLeft, { days: left }) : text.dueToday}</span>}</span>}
      </span>
      {(project.headline || !from) && <span className={`mt-1 block ${project.headline ? "font-serif text-base font-bold sm:text-lg" : "text-sm text-star-dim"}`}>{project.headline ?? text.noHeadline}</span>}
      <HeadlineAge project={project} />
      <PhaseSteps phase={project.phase} />
      {idle && <span className="mt-0.5 block text-xs text-warn">{fill(text.idleNote, { days: QUIET_DAYS })}</span>}
      {from && <span className={`mt-1 block ${project.headline ? "text-sm" : "font-serif text-base font-bold sm:text-lg"}`}>{from.name}：{from.headline}</span>}
      {from && <HeadlineAge project={from} />}
    </button>
    {open && <div className="pb-4" id={`brief-${project.id}`}><BriefDetail project={project} subprojects={children} /></div>}
  </li>;
}

/** 結論寫好之後專案又有新的進度紀錄時，告訴讀的人這句是哪一天寫的。 */
function HeadlineAge({ project }: { project: Project }) {
  const { lang } = useLang();
  if (!headlineOutdated(project)) return null;
  return <span className="mt-0.5 block text-xs text-warn">{fill(BRIEF_TEXT[lang].headlineAsOf, { date: shortDate(localDay(project.headline_at)!, today()) })}</span>;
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
    {subprojects.length > 0 && <ul className="space-y-2">{subprojects.map((child) => { const next = nextKeyDate(child); const late = isLate(child, now); return <li className="text-sm" key={child.id}>
      <span className="flex flex-wrap items-baseline gap-x-2"><Link className="font-semibold hover:text-psi" to={`/projects/${child.id}`}>{child.name}</Link>{child.progress < 100 && <HealthBadge health={child.health} at={child.health_at} />}<span className="text-xs text-star-dim">{progressKnown(child) ? fill(text.progress, { value: child.progress }) : text.noTasks}</span>{next && child.progress < 100 && <span className={`text-xs ${late ? "font-semibold text-danger" : "text-star-dim"}`}>{next.title ? text.next : text.target} {shortDate(next.date, now)}{late && ` ${text.overdue}`}</span>}</span>
      {child.headline && <span className="block">{child.headline}</span>}
      <HeadlineAge project={child} />
    </li>; })}</ul>}
    {/* 工作都在子專案裡時，母專案自己沒有下一步是正常的，不必寫出來。 */}
    {detail && (steps.length > 0 || !subprojects.length) && block(text.nextSteps, steps.length ? <ul className="space-y-1 text-sm">{steps.map((step) => <li className="flex gap-3" key={step.id}><span className={`w-16 shrink-0 text-xs leading-5 ${step.days !== null && step.days < 0 ? "font-semibold text-danger" : "text-star-dim"}`}>{step.date ? shortDate(step.date, now) : "—"}</span><span className="min-w-0 break-words">{step.title}</span></li>)}</ul> : <p className="text-sm text-star-dim">{text.noNextSteps}</p>)}
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {progressKnown(project) && project.progress > 0 && <span className="text-star-dim">{fill(text.progress, { value: project.progress })}</span>}
      <button type="button" className="font-semibold text-psi hover:text-star" aria-expanded={full} disabled={!detail} onClick={() => setFull(!full)}>{full ? text.hide : text.details}</button>
      <Link className="font-semibold text-psi hover:text-star" to={`/projects/${project.id}`}>{text.open} →</Link>
    </div>
    {full && detail && <ProjectGlance detail={detail} openLink={false} />}
  </div>;
}
