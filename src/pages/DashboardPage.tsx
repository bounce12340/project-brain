import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, formatDate, today } from "../api";
import { useAuth } from "../auth";
import { CHART } from "../chartTheme";
import { Empty, ErrorBox, HealthBadge, Loading, PageHeader, ProgressBar, RiskBadge } from "../components/UI";
import { useLang, useT } from "../i18n/LangContext";
import { dashboardGroups, filterMine, isMine, filterProjectsByGroup, filterUpdatesByGroup, mineToggleUseful, readDashboardGroup, readDashboardMine, resolveDashboardGroup, writeDashboardGroup, writeDashboardMine } from "../dashboard-filter";
import { archivableSelection, canArchive, ongoingOnly, deleteConfirmed } from "../project-archive";
import { ProjectGlance } from "../components/ProjectGlance";
import { DashboardMeetings } from "../components/DashboardMeetings";
import { WhenVisible } from "../components/WhenVisible";
import { RiskReview } from "../components/RiskReview";
import type { Project } from "../types";
import { plainMarkdown } from "../markdown";
import { BRIEF_TEXT } from "../brief-i18n";
import { BriefBoard, type BriefRegulation } from "../components/BriefBoard";
import { briefReady, canPrepareBrief, readDashboardView, writeDashboardView, progressKnown, type DashboardView, type ProjectChange } from "../project-brief";

// 圖表在頁面最下面，捲到附近才下載圖表套件（約 100 KB）。
const DashboardCharts = lazy(() => import("../components/DashboardCharts"));
const chartsPlaceholder = <div className="mt-6 grid gap-6 lg:grid-cols-3">{[0, 1, 2].map((i) => <section className="panel h-[318px]" key={i} />)}</div>;

interface DashboardData {
  regulations?: { total: number; items: BriefRegulation[] };
  open_milestones?: Array<{ project_id: string; title: string; due_date: string }>; changes?: ProjectChange[];
  kpis: { active_projects: number; overdue_milestones: number; today_todos: number; week_updates: number };
  projects: Project[]; recent_updates: Array<{ id: string; project_id: string; project_name: string; author_name: string; content: string; created_at: string }>;
  charts: { group_status: Array<Record<string, string | number>>; clinical_enrollments: Array<{ record_date: string; count: number; project_name: string; target_n: number }>; bd_fees: Array<{ month: string; currency: string; total: number }> };
  v6: { quarter: string; key_results: { completed: number; total: number }; license_alerts: Array<{ id: string; name: string; subject: string; expires_at: string; status: string; project_id: string; project_name: string }> };
}

export function DashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null); const t = useT(); const { lang } = useLang(); const { user } = useAuth();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const load = () => api<DashboardData>("/dashboard").then(setData);
  // 組別清單另外取：剛建立、還沒有專案的組別也要能選。
  const [allGroups, setAllGroups] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => { void load(); void api<{ groups: Array<{ id: string; name: string }> }>("/metadata").then((meta) => setAllGroups(meta.groups)).catch(() => undefined); }, []);
  const clinical = useMemo(() => { let total = 0; return (data?.charts.clinical_enrollments ?? []).map((item) => ({ ...item, enrollment: total += Number(item.count), target: item.target_n })); }, [data]);
  // 進度條只列進行中的專案；已完成與已歸檔的收在歸檔專區。
  const ongoing = useMemo(() => ongoingOnly(data?.projects ?? []), [data]);
  // 組別篩選：只影響專案進度清單與最近動態，KPI 與圖表維持全站概況。
  const [savedGroup, setSavedGroup] = useState(readDashboardGroup);
  const groups = useMemo(() => dashboardGroups(ongoing, allGroups), [ongoing, allGroups]);
  const group = resolveDashboardGroup(savedGroup, groups);
  // 「只看我負責的」是否有意義要看全部進行中的專案，不是篩過組別之後的：
  // 否則切到某一組時開關會忽隱忽現，而開著的狀態卻還在默默過濾。
  const [savedMine, setSavedMine] = useState(readDashboardMine);
  const mineUseful = mineToggleUseful(ongoing, user?.id);
  const mine = savedMine && mineUseful;
  // 一鍵 AI 風險審視的範圍：我負責或參與的進行中／暫停專案，不受組別篩選影響。
  const myProjects = useMemo(() => ongoing.filter((project) => isMine(project, user?.id)), [ongoing, user?.id]);
  const visible = useMemo(() => filterMine(filterProjectsByGroup(ongoing, group), user?.id, mine), [ongoing, group, mine, user?.id]);
  // 「近 7 天的變化」也要看得到剛結案或封存的專案，所以從全部專案篩，不只進行中的。
  const changedProjects = useMemo(() => filterMine(filterProjectsByGroup(data?.projects ?? [], group), user?.id, mine), [data, group, mine, user?.id]);
  // 點專案名稱在下方展開快覽，不必切到專案內頁再切分頁。
  const [open, setOpen] = useState<Set<string>>(new Set());
  const visibleUpdates = useMemo(
    () => filterUpdatesByGroup(data?.recent_updates ?? [], visible, group), [data, visible, group]);
  // 預設是主管摘要（只看結論），但要等結論填到一半以上才自動切過去；使用者自己選過就照他選的。
  // 完整清單保留原本的批次管理、AI 風險審視與圖表。
  const [chosenView, setChosenView] = useState<DashboardView | null>(readDashboardView);
  // 自動選的結果在第一次載入時定下來，之後封存專案或換篩選都不會讓畫面自己跳到另一種。
  const autoView = useRef<DashboardView | null>(null);
  if (data && !autoView.current) autoView.current = briefReady(visible) ? "brief" : "full";
  const view = chosenView ?? autoView.current ?? "full";
  const chooseView = (value: DashboardView) => { setChosenView(value); writeDashboardView(value); setSelected(new Set()); };
  const chooseGroup = (value: string) => { setSavedGroup(value); writeDashboardGroup(value); setSelected(new Set()); };
  const chooseMine = (value: boolean) => { setSavedMine(value); writeDashboardMine(value); setSelected(new Set()); };
  const toggleOpen = (id: string) => setOpen((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const archiveSelected = async () => {
    const ids = archivableSelection(visible, selected, user);
    if (!ids.length || !window.confirm(t("dashboard.archiveConfirm", { count: ids.length }))) return;
    setBusy(true); setError("");
    const results = await Promise.allSettled(ids.map((id) => api(`/projects/${id}/archive`, { method: "POST" })));
    const failed = results.filter((result) => result.status === "rejected").length;
    // 部分成功時仍要重新載入：成功的那幾件已經離開清單了。
    if (failed) setError(t("dashboard.archiveFailed", { count: failed }));
    setSelected(new Set()); await load().catch(() => undefined); setBusy(false);
  };

  const deleteSelected = async () => {
    // 刪除與封存的權限規則相同（管理員或擁有者），後端的 canManageProject 也是同一條，
    // 所以沿用同一個選取過濾，不另外寫一份會慢慢跟它分岔的邏輯。
    const ids = archivableSelection(visible, selected, user);
    if (!ids.length) return;
    const keyword = t("dashboard.deleteKeyword");
    if (!deleteConfirmed(window.prompt(t("dashboard.deleteConfirm", { count: ids.length, keyword })), keyword)) return;
    setBusy(true); setError("");
    const results = await Promise.allSettled(ids.map((id) => api(`/projects/${id}`, { method: "DELETE" })));
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed) setError(t("dashboard.deleteFailed", { count: failed }));
    setSelected(new Set()); await load().catch(() => undefined); setBusy(false);
  };

  if (!data) return <Loading />;
  const selectable = visible.filter((project) => canArchive(project, user));
  const pending = archivableSelection(visible, selected, user).length;
  // 只有需要處理的數字才上色：逾期是章紅、今天要做的是琥珀，其他維持墨色。
  const cards = [[t("dashboard.activeProjects"), data.kpis.active_projects, "text-star"], [t("dashboard.overdueMilestones"), data.kpis.overdue_milestones, data.kpis.overdue_milestones > 0 ? "text-danger" : "text-star"], [t("dashboard.todayTodos"), data.kpis.today_todos, data.kpis.today_todos > 0 ? "text-warn" : "text-star"], [t("dashboard.weekUpdates"), data.kpis.week_updates, "text-star"], [`${data.v6.quarter} KR`, `${data.v6.key_results.completed}/${data.v6.key_results.total}`, "text-star"]] as const;
  const brief = BRIEF_TEXT[lang];
  const hiddenDecisions = ongoing.filter((project) => project.decision_needed).length - visible.filter((project) => project.decision_needed).length;
  const viewSwitch = <div role="group" aria-label={brief.viewLabel} className="flex gap-1 rounded-control border border-nexus-line p-1">{([["brief", brief.viewBrief], ["full", brief.viewFull]] as const).map(([key, label]) => <button key={key} type="button" aria-pressed={view === key} className={`rounded-control px-3 py-1 text-sm ${view === key ? "bg-nexus-raised font-semibold text-star" : "text-star-dim hover:text-star"}`} onClick={() => chooseView(key)}>{label}</button>)}</div>;
  const licenseAlerts = data.v6.license_alerts.length > 0 && <section className="panel mb-6 border-danger"><h2 className="font-bold text-danger">{t("dashboard.licenseAlerts")}</h2><div className="mt-3 grid gap-3 md:grid-cols-2">{data.v6.license_alerts.map((item) => <Link className="border border-nexus-line p-3 hover:border-danger" to={`/projects/${item.project_id}`} key={item.id}><div className="flex items-start justify-between gap-3"><div><p className="font-medium">{item.name}</p><p className="text-xs text-star-dim">{item.project_name} · {item.subject}</p></div><span className="badge text-danger">{item.expires_at}</span></div></Link>)}</div></section>;
  const headerActions = <div className="no-print flex flex-wrap items-center gap-3">{ongoing.some((project) => canPrepareBrief(project, user)) && <Link className="btn-secondary" to="/briefs">{brief.organize}</Link>}{view === "brief" && <button type="button" className="btn-secondary" onClick={() => window.print()}>{brief.print}</button>}{viewSwitch}</div>;
  if (view === "brief") return <><PageHeader title={t("nav.dashboard")} description={brief.description} actions={headerActions} />
    <p className="print-only mb-4 text-sm">{today()}{group && ` · ${groups.find((item) => item.id === group)?.name ?? ""}`}{mine && ` · ${t("dashboard.mineOnly")}`}</p>
    {(mineUseful || groups.length > 1) && <div className="no-print mb-4 flex flex-wrap items-center gap-3">
      {groups.length > 1 && <select className="!py-1.5 text-sm" aria-label={t("dashboard.groupFilter")} value={group} onChange={(event) => chooseGroup(event.target.value)}><option value="">{t("dashboard.allGroups")}</option>{groups.map((item) => <option value={item.id} key={item.id}>{item.count ? item.name : t("dashboard.groupEmpty", { name: item.name })}</option>)}</select>}
      {mineUseful && <label className="flex cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={mine} onChange={(event) => chooseMine(event.target.checked)} />{t("dashboard.mineOnly")}</label>}
    </div>}
    {error && <ErrorBox message={error} />}
    {licenseAlerts}
    <div data-tour="kpi" className="space-y-6">{!visible.length && <Empty>{t(mine ? "dashboard.noMine" : "dashboard.noProjects")}</Empty>}
      {(visible.length > 0 || hiddenDecisions > 0 || (data.regulations?.total ?? 0) > 0) && <BriefBoard projects={visible} changedProjects={changedProjects} changes={data.changes ?? []} milestones={data.open_milestones ?? []} hiddenDecisions={hiddenDecisions} regulations={data.regulations ?? { total: 0, items: [] }} />}</div>
  </>;
  return <><PageHeader title={t("nav.dashboard")} description={t("dashboard.description")} actions={headerActions} />
    {/* 收文登記簿的一列：五個數字共用一張紙，用細線分欄，不再是五個一樣的方塊。 */}
    <dl data-tour="kpi" className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-sheet border border-nexus-line bg-nexus-line shadow-[0_1px_0_rgb(var(--color-nexus-line))] lg:grid-cols-5">{cards.map(([label, value, color], index) => <div className={`bg-nexus px-4 py-3 sm:px-5 sm:py-4 ${index === cards.length - 1 ? "col-span-2 lg:col-span-1" : ""}`} key={label}><dt className="text-sm text-star-dim">{label}</dt><dd className={`mt-1 font-serif text-3xl font-bold leading-tight ${color}`}>{value}</dd></div>)}</dl>
    {licenseAlerts}
    {myProjects.length > 0 && <RiskReview projects={myProjects} onDone={() => void load().catch(() => undefined)} />}
    {/* items-start：左欄專案少的時候不要被右欄撐高，留下一大片空白。 */}
    <div className="grid items-start gap-6 lg:grid-cols-3"><section className="panel lg:col-span-2">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-bold">{t("dashboard.groupProgress")}<span className="ml-2 text-sm font-normal text-star-dim">{t("common.items", { count: visible.length })}</span></h2>
        <div className="flex flex-wrap items-center gap-3">
          {mineUseful && <label className="flex cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={mine} onChange={(event) => chooseMine(event.target.checked)} />{t("dashboard.mineOnly")}</label>}
          {groups.length > 1 && <select className="!py-1.5 text-sm" aria-label={t("dashboard.groupFilter")} value={group} onChange={(event) => chooseGroup(event.target.value)}><option value="">{t("dashboard.allGroups")}</option>{groups.map((item) => <option value={item.id} key={item.id}>{item.count ? item.name : t("dashboard.groupEmpty", { name: item.name })}</option>)}</select>}
          {selectable.length > 0 && <><button className="btn-secondary !px-3 !py-1.5 text-sm" disabled={!pending || busy} onClick={() => void archiveSelected()}>{busy ? t("common.processing") : t("dashboard.archiveSelected", { count: pending })}</button><button className="btn-danger !px-3 !py-1.5 text-sm" disabled={!pending || busy} onClick={() => void deleteSelected()}>{t("dashboard.deleteSelected", { count: pending })}</button></>}
        </div>
      </div>
      {error && <ErrorBox message={error} />}
      <div className="space-y-4">{visible.length ? visible.map((project) => {
        const expanded = open.has(project.id);
        return <div className={`rounded-card border border-l-4 bg-nexus-raised transition ${expanded ? "border-psi border-l-psi" : "border-nexus-line border-l-gold-dim hover:border-l-gold"}`} key={project.id}>
          <div className="flex items-start gap-2 p-3">
            {canArchive(project, user) && <label className="touch-target shrink-0 cursor-pointer"><input type="checkbox" className="h-4 w-4" checked={selected.has(project.id)} onChange={() => toggle(project.id)} aria-label={t("dashboard.selectProject", { name: project.name })} /></label>}
            {/* 整列是展開快覽的按鈕；進專案內頁的連結在快覽裡，兩者不能巢狀。 */}
            <button type="button" className="block min-w-0 flex-1 text-left" aria-expanded={expanded} aria-controls={`glance-${project.id}`} aria-label={t("glance.toggle", { name: project.name })} onClick={() => toggleOpen(project.id)}>
              <div className="mb-2 flex justify-between gap-3"><span className="font-serif font-semibold"><span aria-hidden="true" className={`mr-1.5 inline-block font-sans text-star-dim transition-transform ${expanded ? "rotate-90" : ""}`}>▸</span>{project.visibility === "private" && "🔒 "}{project.name}</span><span className="flex shrink-0 items-center gap-3 text-xs text-star-dim">{project.group_name}<HealthBadge health={project.health} at={project.health_at} /><RiskBadge level={project.risk_level} /></span></div>
              <ProgressBar value={project.progress} known={progressKnown(project)} />
            </button>
          </div>
          {expanded && <div id={`glance-${project.id}`} className="border-t border-nexus-line p-3 sm:p-4"><ProjectGlance projectId={project.id} /></div>}
        </div>;
      }) : <Empty>{group && !groups.find((item) => item.id === group)?.count ? t("dashboard.noProjectsInGroup", { name: groups.find((item) => item.id === group)?.name ?? "" }) : t(mine ? "dashboard.noMine" : "dashboard.noProjects")}</Empty>}</div>
      {selectable.length > 0 && <p className="mt-4 text-sm text-star-dim">{t("dashboard.archiveHint")} <Link className="font-semibold text-psi hover:text-star" to="/archive">{t("archive.title")}</Link></p>}
    </section>
      <div className="space-y-6">
        <section className="panel"><h2 className="mb-4 font-bold">{t("dashboard.recentActivity")}{group && <span className="ml-2 text-sm font-normal text-star-dim">{groups.find((item) => item.id === group)?.name}</span>}</h2><div className="space-y-4">{visibleUpdates.length ? visibleUpdates.map((item) => <Link to={`/projects/${item.project_id}`} className="block border-l-2 border-gold-dim pl-3 hover:text-psi" key={item.id}><p className="text-sm font-medium">{item.project_name}</p><p className="mt-1 line-clamp-2 whitespace-pre-line text-sm text-star-dim">{plainMarkdown(item.content)}</p><p className="mt-1 text-xs text-star-dim">{item.author_name} · {formatDate(item.created_at, true, lang)}</p></Link>) : <Empty>{t(group ? "dashboard.noActivityInGroup" : "dashboard.noActivity")}</Empty>}</div></section>
        <DashboardMeetings />
      </div>
    </div>
    <WhenVisible placeholder={chartsPlaceholder}>
      <Suspense fallback={chartsPlaceholder}>
        <DashboardCharts groupStatus={data.charts.group_status} clinical={clinical} bdFees={data.charts.bd_fees} />
      </Suspense>
    </WhenVisible>
  </>;
}

