import type { Project } from "./types";
import { isMine } from "./dashboard-filter";
import { localDay } from "./project-glance";
import { healthState, type Health } from "./project-health";
import type { ProjectPhase } from "./project-phase";
import { parseServerDate } from "./utils/server-date";

/**
 * 儀表板的主管版面：把專案依「主管要不要花時間看」分區，而不是並排列出。
 * 只看負責人標的燈號，不看 AI 風險等級——兩個燈號並列時常互相矛盾，主管無從判斷。
 */

/** 超過這麼多天沒有動靜就收進「待更新」，與每日提醒的「專案停滯」相同。 */
export const QUIET_DAYS = 21;

/** 目標日在這麼多天內、還沒完成的，一律列入「需要注意」。 */
export const DUE_SOON_DAYS = 30;
/** 已經收進「待更新」的專案，關鍵日期在這麼多天內就拉回「需要注意」：日期逼近卻沒人更新，正是主管該知道的。 */
export const QUIET_DUE_DAYS = 90;
/** 例行作業只在關鍵日期剩這麼多天時才出現；它本來就很少更新，不套用上面兩條。 */
export const ROUTINE_DUE_DAYS = 7;
/** 「需要主管決定的事」超過這麼多天沒有人再確認，就提醒負責人看看是不是已經決定了。 */
export const DECISION_REVIEW_DAYS = 14;

export type BriefProject = Pick<Project, "id" | "name" | "status" | "progress" | "health" | "health_at" | "headline" | "headline_at" | "decision_needed" | "decision_at" | "last_note_at" | "next_milestone" | "target_date" | "parent_id" | "routine" | "phase"> & { last_activity_at?: string };
export type BriefBucket = "attention" | "ongoing" | "quiet" | "routine" | "paused" | "done";
/** lit：燈號來自哪個專案（母專案自己或某個子專案）；keyDate：母子專案裡最近的關鍵日期。 */
export interface BriefItem<T extends BriefProject> { project: T; children: T[]; light: Health | null; lit: T | null; keyDate: KeyDate<T> | null; overdue: boolean; dueSoon: boolean; /** 母子專案都超過 QUIET_DAYS 天沒有動靜。 */ idle: boolean }
export interface KeyDate<T extends BriefProject = BriefProject> { date: string; title: string | null; project: T }
export interface BriefBoardData<T extends BriefProject> { decisions: T[]; sections: Record<BriefBucket, BriefItem<T>[]> }

const LIGHT_RANK: Record<Health, number> = { off_track: 0, at_risk: 1, on_track: 2 };
const lightOf = (project: BriefProject): Health | null => healthState(project.health, project.health_at).level;
const unfinished = <T extends BriefProject>(projects: T[]): T[] => projects.filter((project) => project.progress < 100);

/** 燈號最差的那個專案；同樣等級時排在前面的優先（母專案傳在最前面）。 */
export function worstLit<T extends BriefProject>(projects: T[]): T | null {
  return projects.reduce<T | null>((worst, project) => {
    const light = lightOf(project);
    if (!light) return worst;
    const current = worst && lightOf(worst);
    return !current || LIGHT_RANK[light] < LIGHT_RANK[current] ? project : worst;
  }, null);
}

const idleDays = (project: BriefProject, now: number): number => {
  const at = project.last_activity_at ? parseServerDate(project.last_activity_at).getTime() : Number.NaN;
  return Number.isNaN(at) ? 0 : Math.floor((now - at) / 86_400_000);
};

/** 下一個關鍵日期：未完成的里程碑與目標日，取較早的；同一天時用里程碑，因為有名稱。 */
export function nextKeyDate<T extends BriefProject>(project: T): KeyDate<T> | null {
  const milestone = project.next_milestone?.due_date ? { date: project.next_milestone.due_date, title: project.next_milestone.title, project } : null;
  const target = project.target_date ? { date: project.target_date, title: null, project } : null;
  return milestone && target ? (target.date < milestone.date ? target : milestone) : milestone ?? target;
}

/** 日期已過而且還在進行；做完或暫停的不算。 */
export const isLate = (project: BriefProject, today: string): boolean => project.progress < 100 && project.status !== "paused" && (nextKeyDate(project)?.date ?? today) < today;

export const daysUntil = (date: string, today: string): number => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);

/**
 * 快到期：目標日在 30 天內；或很久沒更新（idle，看整個母子專案）、但關鍵日期在 90 天內。
 * 單純有里程碑快到、而且有在更新的，照常列在進行中。例行作業只看日期是不是就在這幾天。
 */
export function isDueSoon(project: BriefProject, today: string, { idle, routine }: { idle: boolean; routine: boolean }): boolean {
  if (project.progress >= 100 || project.status === "paused") return false;
  const within = (date: string | null | undefined, days: number) => { if (!date) return false; const left = daysUntil(date, today); return left >= 0 && left <= days; };
  if (routine) return within(nextKeyDate(project)?.date, ROUTINE_DUE_DAYS);
  return within(project.target_date, DUE_SOON_DAYS) || (idle && within(nextKeyDate(project)?.date, QUIET_DUE_DAYS));
}

function toItem<T extends BriefProject>(project: T, children: T[], today: string, now: number): BriefItem<T> {
  const all = [project, ...children];
  // 已經做完的（子）專案留著的舊燈號與舊日期不再算數；全部做完時才顯示原本的。
  const open = unfinished(all);
  const counted = open.length ? open : all;
  const lit = worstLit(counted);
  // 暫停的專案日期過了是預期中的事：不算逾期，也不蓋掉還在進行的那幾個的日期。
  const running = open.filter((entry) => entry.status !== "paused");
  const keyDate = (running.length ? running : counted).map(nextKeyDate).filter((value): value is KeyDate<T> => value !== null).sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
  const overdue = running.some((entry) => isLate(entry, today));
  const idle = Math.min(...all.map((entry) => idleDays(entry, now))) > QUIET_DAYS;
  const dueSoon = running.some((entry) => isDueSoon(entry, today, { idle, routine: !!project.routine }));
  return { project, children, light: lit && lightOf(lit), lit, keyDate, overdue, dueSoon, idle };
}

export function briefBucket(item: BriefItem<BriefProject>): BriefBucket {
  const all = [item.project, ...item.children];
  const open = unfinished(all);
  if (!open.length) return "done";
  // 有風險、日期已過或快到期的一定要看得到，就算很久沒更新、或是例行作業。
  if (item.light === "off_track" || item.light === "at_risk" || item.overdue || item.dueSoon) return "attention";
  if (open.every((entry) => entry.status === "paused")) return "paused";
  if (item.project.routine) return "routine";
  return item.idle ? "quiet" : "ongoing";
}

/** 1/15；離今天超過 10 個月或已過去超過 2 個月時加上年份，免得看錯年。 */
export function shortDate(date: string, today: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const diff = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000;
  return diff > 300 || diff < -60 ? `${year}/${month}/${day}` : `${month}/${day}`;
}

export function buildBriefBoard<T extends BriefProject>(projects: T[], now = Date.now()): BriefBoardData<T> {
  const today = localDay(new Date(now).toISOString())!;
  const ids = new Set(projects.map((project) => project.id));
  const byParent = new Map<string, T[]>();
  // 看不到母專案（或母專案被篩掉）的子專案照一般專案列出。
  for (const project of projects) if (project.parent_id && ids.has(project.parent_id)) byParent.set(project.parent_id, [...(byParent.get(project.parent_id) ?? []), project]);
  const sections: BriefBoardData<T>["sections"] = { attention: [], ongoing: [], quiet: [], routine: [], paused: [], done: [] };
  for (const project of projects) {
    if (project.parent_id && ids.has(project.parent_id)) continue;
    const item = toItem(project, byParent.get(project.id) ?? [], today, now);
    sections[briefBucket(item)].push(item);
  }
  const byDate = (a: BriefItem<T>, b: BriefItem<T>) => (a.keyDate?.date ?? "9999").localeCompare(b.keyDate?.date ?? "9999") || a.project.name.localeCompare(b.project.name, "zh-Hant");
  for (const list of Object.values(sections)) list.sort(byDate);
  sections.attention.sort((a, b) => LIGHT_RANK[a.light ?? "on_track"] - LIGHT_RANK[b.light ?? "on_track"] || byDate(a, b));
  return { decisions: projects.filter((project) => project.decision_needed), sections };
}

/** 母專案那一列要不要多顯示一句子專案的結論：燈號來自子專案時說明原因；母專案自己沒寫時拿子專案的補上。 */
export function childHeadline<T extends BriefProject>({ project, children, lit }: BriefItem<T>): T | null {
  if (lit && lit.id !== project.id && lit.headline) return lit;
  if (project.headline) return null;
  const written = children.filter((child) => child.headline);
  return unfinished(written)[0] ?? written[0] ?? null;
}

const hasHeadline = (item: BriefItem<BriefProject>): boolean => [item.project, ...item.children].some((project) => project.headline);

/** 攤開顯示的專案裡，還有幾案（連同子專案）一句結論都沒有。 */
export function missingHeadlines({ sections }: BriefBoardData<BriefProject>): number {
  return [...sections.attention, ...sections.ongoing].filter((item) => !hasHeadline(item)).length;
}

/** 結論寫好之後又有人寫了新的進度紀錄（給一分鐘誤差：發進度時會同時寫結論）。改名、勾任務這類小更新不算。 */
export function headlineOutdated(project: BriefProject): boolean {
  if (!project.headline || !project.headline_at || !project.last_note_at) return false;
  return parseServerDate(project.last_note_at).getTime() - parseServerDate(project.headline_at).getTime() > 60_000;
}

/** 掛著等主管決定的事太久沒有人再確認，可能早就決定了。 */
export function decisionStale(project: BriefProject, now = Date.now()): boolean {
  if (!project.decision_needed || !project.decision_at) return false;
  return now - parseServerDate(project.decision_at).getTime() > DECISION_REVIEW_DAYS * 86_400_000;
}

// ---------- 依產品分組、關鍵日期、最近的變化 ----------

export interface ProductGroup<T extends BriefProject> { product: string; items: BriefItem<T>[]; lit: T | null; keyDate: KeyDate<T> | null }

/**
 * 同一個產品的專案放在一起。例行作業、暫停與已完成的不列；沒填產品的放最後一組（product 是空字串）。
 * 子專案的產品和母專案不同時，放到它自己的產品底下，否則那個產品的紅燈會藏在別組裡。
 */
export function groupByProduct<T extends BriefProject & { product?: string }>({ sections }: BriefBoardData<T>, now = Date.now()): ProductGroup<T>[] {
  const today = localDay(new Date(now).toISOString())!;
  const productOf = (project: T) => (project.product ?? "").replace(/\s+/g, " ").trim();
  const groups = new Map<string, ProductGroup<T>>();
  const items = [...sections.attention, ...sections.ongoing, ...sections.quiet].flatMap((item) => {
    const own = productOf(item.project).toLowerCase();
    const apart = item.children.filter((child) => productOf(child) && productOf(child).toLowerCase() !== own);
    if (!apart.length) return [item];
    return [toItem(item.project, item.children.filter((child) => !apart.includes(child)), today, now), ...apart.filter((child) => child.progress < 100 && child.status !== "paused").map((child) => toItem(child, [], today, now))];
  });
  for (const item of items) {
    const product = productOf(item.project);
    const key = product.toLowerCase();
    const group = groups.get(key) ?? { product, items: [], lit: null, keyDate: null };
    group.items.push(item);
    group.lit = worstLit([...(group.lit ? [group.lit] : []), ...(item.lit ? [item.lit] : [])]);
    if (item.keyDate && (!group.keyDate || item.keyDate.date < group.keyDate.date)) group.keyDate = item.keyDate;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(!a.product) - Number(!b.product) || (a.keyDate?.date ?? "9999").localeCompare(b.keyDate?.date ?? "9999") || a.product.localeCompare(b.product, "zh-Hant"));
}

export interface KeyDateMonth<T extends BriefProject> { month: string; dates: KeyDate<T>[] }

/**
 * 未來 12 個月的關鍵日期（未完成的里程碑與目標日），依月份排列；已經過了的收在 late。
 * 12 個月都會列出來，沒有事的月份是空的，才看得出哪幾個月會擠在一起。
 */
export function keyDateCalendar<T extends BriefProject>(projects: T[], milestones: Array<{ project_id: string; title: string; due_date: string }>, today: string): { late: KeyDate<T>[]; months: KeyDateMonth<T>[] } {
  const open = new Map(projects.filter((project) => project.progress < 100 && project.status === "active").map((project) => [project.id, project]));
  const dates = [
    ...milestones.flatMap(({ project_id, title, due_date }): KeyDate<T>[] => { const project = open.get(project_id); return project ? [{ date: due_date, title, project }] : []; }),
    ...[...open.values()].flatMap((project): KeyDate<T>[] => project.target_date ? [{ date: project.target_date, title: null, project }] : []),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.project.name.localeCompare(b.project.name, "zh-Hant"));
  const start = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 1;
  const months = Array.from({ length: 12 }, (_, index) => `${Math.floor((start + index) / 12)}-${String((start + index) % 12 + 1).padStart(2, "0")}`);
  return { late: dates.filter((item) => item.date < today), months: months.map((month) => ({ month, dates: dates.filter((item) => item.date >= today && item.date.startsWith(month)) })) };
}

/** 最近幾天的一件變化；由後端 project-overview.ts 的 recentChanges 產生。 */
export type ProjectChange = { project_id: string } & (
  | { kind: "health"; from: Health | null; to: Health }
  | { kind: "headline"; text: string }
  | { kind: "phase"; phase: ProjectPhase }
  | { kind: "milestone"; text: string }
  | { kind: "created" } | { kind: "completed" } | { kind: "archived" }
);

/** 變化依專案收成一列；燈號變差的排最前面，其餘照專案名稱。只留 projects 裡有的（套用組別等篩選）。 */
export function changesByProject<T extends { id: string; name: string }>(changes: ProjectChange[], projects: T[]): Array<{ project: T; changes: ProjectChange[] }> {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const rows = new Map<string, { project: T; changes: ProjectChange[] }>();
  for (const change of changes) {
    const project = byId.get(change.project_id);
    if (!project) continue;
    const row = rows.get(project.id) ?? { project, changes: [] };
    row.changes.push(change);
    rows.set(project.id, row);
  }
  const worse = (row: { changes: ProjectChange[] }) => row.changes.some((change) => change.kind === "health" && change.to !== "on_track" && (!change.from || LIGHT_RANK[change.to] < LIGHT_RANK[change.from]));
  return [...rows.values()].sort((a, b) => Number(worse(b)) - Number(worse(a)) || a.project.name.localeCompare(b.project.name, "zh-Hant"));
}

/** 自動進度但一項任務、里程碑、待辦或 KR 都沒有時，0% 不是「沒做」，是「還沒拆」，不該顯示成百分比。 */
export const progressKnown = (project: { progress: number; progress_mode?: string; has_work?: number }): boolean => project.progress_mode !== "auto" || project.progress > 0 || project.has_work !== 0;

/** 整理頁要不要請負責人再看一次。 */
export const briefNeedsReview = (project: BriefProject, now = Date.now()): boolean => headlineOutdated(project) || decisionStale(project, now);

/** 誰可以填主管摘要，與後端 canEditProgress 相同：管理員、負責人、專案成員，以及同組的一般成員（實習生要在成員名單內）。 */
export function canPrepareBrief(project: Pick<Project, "owner_id" | "group_id" | "member_ids">, user: { id: string; role: string; group_id: string | null } | null | undefined): boolean {
  if (!user) return false;
  return user.role === "admin" || isMine(project, user.id) || (user.role === "member" && user.group_id === project.group_id);
}

/**
 * 結論填到一半以上才值得預設給主管看；剛上線還沒人填時，整頁「尚未填寫結論」比原本的清單更難用。
 * 只看會攤開顯示的專案（需要注意、進行中），收起來的不算；子專案有寫也算。
 */
export function briefReady(projects: BriefProject[], now = Date.now()): boolean {
  const board = buildBriefBoard(projects, now);
  const shown = board.sections.attention.length + board.sections.ongoing.length;
  return shown > 0 && missingHeadlines(board) * 2 <= shown;
}

/** 主管摘要裡的三種看法：依狀態、依產品、關鍵日期。 */
export const BRIEF_LAYOUTS = ["state", "product", "dates"] as const;
export type BriefLayout = typeof BRIEF_LAYOUTS[number];
const LAYOUT_KEY = "brain.dashboard.brief-layout";
export function readBriefLayout(storage: Pick<Storage, "getItem"> = localStorage): BriefLayout {
  try { return BRIEF_LAYOUTS.find((value) => value === storage.getItem(LAYOUT_KEY)) ?? "state"; } catch { return "state"; }
}
export function writeBriefLayout(layout: BriefLayout, storage: Pick<Storage, "setItem"> = localStorage): void {
  try { storage.setItem(LAYOUT_KEY, layout); } catch { /* 存不進去只是下次要重選 */ }
}

const VIEW_KEY = "brain.dashboard.view";
export type DashboardView = "brief" | "full";
/** 使用者自己選過的顯示方式；沒選過回 null，由 briefReady 決定。 */
export function readDashboardView(storage: Pick<Storage, "getItem"> = localStorage): DashboardView | null {
  try { const value = storage.getItem(VIEW_KEY); return value === "full" || value === "brief" ? value : null; } catch { return null; }
}
export function writeDashboardView(view: DashboardView, storage: Pick<Storage, "setItem"> = localStorage): void {
  try { storage.setItem(VIEW_KEY, view); } catch { /* 存不進去只是下次要重選 */ }
}
