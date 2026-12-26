import type { Project } from "./types";
import { isMine } from "./dashboard-filter";
import { localDay } from "./project-glance";
import { healthState, type Health } from "./project-health";
import { parseServerDate } from "./utils/server-date";

/**
 * 儀表板的主管版面：把專案依「主管要不要花時間看」分區，而不是並排列出。
 * 只看負責人標的燈號，不看 AI 風險等級——兩個燈號並列時常互相矛盾，主管無從判斷。
 */

/** 超過這麼多天沒有動靜就收進「待更新」，與每日提醒的「專案停滯」相同。 */
export const QUIET_DAYS = 21;

/** 「需要主管決定的事」超過這麼多天沒有人再確認，就提醒負責人看看是不是已經決定了。 */
export const DECISION_REVIEW_DAYS = 14;

export type BriefProject = Pick<Project, "id" | "name" | "status" | "progress" | "health" | "health_at" | "headline" | "headline_at" | "decision_needed" | "decision_at" | "last_note_at" | "next_milestone" | "target_date" | "parent_id"> & { last_activity_at?: string };
export type BriefBucket = "attention" | "ongoing" | "quiet" | "paused" | "done";
/** lit：燈號來自哪個專案（母專案自己或某個子專案）；keyDate：母子專案裡最近的關鍵日期。 */
export interface BriefItem<T extends BriefProject> { project: T; children: T[]; light: Health | null; lit: T | null; keyDate: KeyDate<T> | null; overdue: boolean }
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

function toItem<T extends BriefProject>(project: T, children: T[], today: string): BriefItem<T> {
  const all = [project, ...children];
  // 已經做完的（子）專案留著的舊燈號與舊日期不再算數；全部做完時才顯示原本的。
  const open = unfinished(all);
  const counted = open.length ? open : all;
  const lit = worstLit(counted);
  // 暫停的專案日期過了是預期中的事：不算逾期，也不蓋掉還在進行的那幾個的日期。
  const running = open.filter((entry) => entry.status !== "paused");
  const keyDate = (running.length ? running : counted).map(nextKeyDate).filter((value): value is KeyDate<T> => value !== null).sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
  const overdue = running.some((entry) => isLate(entry, today));
  return { project, children, light: lit && lightOf(lit), lit, keyDate, overdue };
}

export function briefBucket(item: BriefItem<BriefProject>, now: number): BriefBucket {
  const all = [item.project, ...item.children];
  const open = unfinished(all);
  if (!open.length) return "done";
  // 有風險或日期已過的一定要看得到，就算很久沒更新。
  if (item.light === "off_track" || item.light === "at_risk" || item.overdue) return "attention";
  if (open.every((entry) => entry.status === "paused")) return "paused";
  return Math.min(...all.map((entry) => idleDays(entry, now))) > QUIET_DAYS ? "quiet" : "ongoing";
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
  const sections: BriefBoardData<T>["sections"] = { attention: [], ongoing: [], quiet: [], paused: [], done: [] };
  for (const project of projects) {
    if (project.parent_id && ids.has(project.parent_id)) continue;
    const item = toItem(project, byParent.get(project.id) ?? [], today);
    sections[briefBucket(item, now)].push(item);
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

const VIEW_KEY = "brain.dashboard.view";
export type DashboardView = "brief" | "full";
/** 使用者自己選過的顯示方式；沒選過回 null，由 briefReady 決定。 */
export function readDashboardView(storage: Pick<Storage, "getItem"> = localStorage): DashboardView | null {
  try { const value = storage.getItem(VIEW_KEY); return value === "full" || value === "brief" ? value : null; } catch { return null; }
}
export function writeDashboardView(view: DashboardView, storage: Pick<Storage, "setItem"> = localStorage): void {
  try { storage.setItem(VIEW_KEY, view); } catch { /* 存不進去只是下次要重選 */ }
}
