import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { today } from "../api";
import { BRIEF_TEXT, fill, type BriefText } from "../brief-i18n";
import { useLang, useT } from "../i18n/LangContext";
import { changesByProject, daysUntil, keyDateCalendar, shortDate, type KeyDate, type ProjectChange } from "../project-brief";
import { PHASE_LABEL, PROJECT_PHASES, type ProjectPhase } from "../project-phase";
import type { Project } from "../types";
import { HEALTH_KEY } from "./UI";

/** 查登、展延類案子走到哪一步；目前的階段用粗體與實心點，不只靠顏色。 */
export function PhaseSteps({ phase }: { phase?: ProjectPhase | null }) {
  const { lang } = useLang();
  if (!phase) return null;
  const at = PROJECT_PHASES.indexOf(phase);
  return <span className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs" role="img" aria-label={fill(BRIEF_TEXT[lang].phaseNow, { phase: PHASE_LABEL[lang][phase] })}>
    {PROJECT_PHASES.map((step, index) => <span aria-hidden="true" className={`inline-flex items-center gap-1 ${index === at ? "font-bold text-star" : "text-star-dim"}`} key={step}>
      {index > 0 && <span className="mr-0.5 inline-block h-px w-3 bg-nexus-line" />}
      <span className={`inline-block h-2 w-2 rounded-full border border-current ${index <= at ? "bg-current" : ""}`} />{PHASE_LABEL[lang][step]}
    </span>)}
  </span>;
}

function changeText(change: ProjectChange, text: BriefText, lang: "zh" | "en", light: (value: keyof typeof HEALTH_KEY) => string): string {
  switch (change.kind) {
    case "health": return change.from ? fill(text.changeLight, { from: light(change.from), to: light(change.to) }) : fill(text.changeLightNew, { to: light(change.to) });
    // 結論本身在下面那一列就看得到，這裡只說有更新。
    case "headline": return text.changeHeadline;
    case "phase": return fill(text.changePhase, { phase: PHASE_LABEL[lang][change.phase] });
    case "milestone": return fill(text.changeMilestone, { text: change.text });
    case "created": return text.changeCreated;
    case "completed": return text.changeCompleted;
    case "archived": return text.changeArchived;
  }
}

const CHANGES_SHOWN = 3;
/** 近 7 天真的變了什麼：燈號、階段、結論、完成的里程碑。一案一行；沒有變化時只留一句，主管就知道不用找。 */
export function RecentChanges({ changes, projects }: { changes: ProjectChange[]; projects: Project[] }) {
  const { lang } = useLang();
  const t = useT();
  const text = BRIEF_TEXT[lang];
  const [all, setAll] = useState(false);
  const rows = useMemo(() => changesByProject(changes, projects), [changes, projects]);
  if (!rows.length) return <p className="text-sm text-star-dim">{text.noChanges}</p>;
  return <section className="panel" aria-label={text.changes}>
    <h2 className="font-bold">{text.changes}<span className="ml-2 text-sm font-normal text-star-dim">{fill(text.count, { count: rows.length })}</span></h2>
    <ul className="mt-2 space-y-1.5">{(all ? rows : rows.slice(0, CHANGES_SHOWN)).map(({ project, changes: items }) => <li className="text-sm" key={project.id}>
      <Link className="font-semibold hover:text-psi" to={`/projects/${project.id}`}>{project.name}</Link>
      <span className="text-star-dim">　{items.map((change) => changeText(change, text, lang, (value) => t(HEALTH_KEY[value]))).join(text.listSeparator)}</span>
    </li>)}</ul>
    {!all && rows.length > CHANGES_SHOWN && <p className="print-only mt-2 text-sm">{fill(text.notListed, { count: rows.length - CHANGES_SHOWN })}</p>}
    {rows.length > CHANGES_SHOWN && <button type="button" className="mt-3 text-sm font-semibold text-psi hover:text-star" aria-expanded={all} onClick={() => setAll(!all)}>{all ? text.hide : fill(text.moreChanges, { count: rows.length - CHANGES_SHOWN })}</button>}
  </section>;
}

/** 未來 12 個月的關鍵日期：上面一排看哪幾個月會擠在一起，下面照月份列出是哪些事。 */
export function KeyDates({ projects, milestones }: { projects: Project[]; milestones: Array<{ project_id: string; title: string; due_date: string }> }) {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const now = today();
  const { late, months } = useMemo(() => keyDateCalendar(projects, milestones, now), [projects, milestones, now]);
  const busiest = Math.max(1, ...months.map((item) => item.dates.length));
  const format = (month: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(lang === "en" ? "en-US" : "zh-TW", { timeZone: "UTC", ...options }).format(new Date(`${month}-01T00:00:00Z`));
  const item = ({ date, title, project }: KeyDate<Project>, index: number) => {
    const left = daysUntil(date, now);
    return <li className="flex gap-3 text-sm" key={`${project.id}-${date}-${index}`}>
      <span className={`w-20 shrink-0 ${left < 0 ? "font-semibold text-danger" : "text-star-dim"}`}>{shortDate(date, now)}</span>
      <span className="min-w-0"><Link className="font-semibold hover:text-psi" to={`/projects/${project.id}`}>{project.name}</Link><span className="text-star-dim">　{title ?? text.target}</span></span>
    </li>;
  };
  if (!late.length && months.every((month) => !month.dates.length)) return <section className="panel"><p className="text-sm text-star-dim">{text.noKeyDates}</p></section>;
  return <section className="panel print-flow space-y-5" aria-label={text.layout.dates}>
    <ol className="grid grid-cols-6 gap-x-1 gap-y-3 sm:grid-cols-12" aria-label={text.monthOverview}>{months.map(({ month, dates }) => <li className="text-center" key={month}>
      <span className="flex h-12 items-end justify-center" aria-hidden="true"><span className={`w-6 rounded-t ${dates.length ? "bg-psi" : "bg-nexus-line"}`} style={{ height: dates.length ? `${Math.max(12, Math.round(100 * dates.length / busiest))}%` : "2px" }} /></span>
      <span className={`mt-1 block text-xs ${dates.length ? "font-semibold" : "text-star-dim"}`}>{format(month, { month: "short" })}</span>
      <span className="block text-xs text-star-dim">{dates.length ? fill(text.itemCount, { count: dates.length }) : "—"}</span>
    </li>)}</ol>
    {late.length > 0 && <div><h3 className="mb-2 font-bold text-danger">{text.overdueDates}</h3><ul className="space-y-1.5">{late.map(item)}</ul></div>}
    {months.filter((month) => month.dates.length > 0).map(({ month, dates }) => <div key={month}><h3 className="mb-2 font-bold">{format(month, { year: "numeric", month: "long" })}</h3><ul className="space-y-1.5">{dates.map(item)}</ul></div>)}
  </section>;
}
