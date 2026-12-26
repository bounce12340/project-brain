import type { Project } from "./types";
import { healthState, type Health } from "./project-health";
import { parseServerDate } from "./utils/server-date";

/**
 * 儀表板的主管版面：把專案依「主管要不要花時間看」分區，而不是並排列出。
 * 只看負責人標的燈號，不看 AI 風險等級——兩個燈號並列時常互相矛盾，主管無從判斷。
 */

/** 超過這麼多天沒有動靜就收進「待更新」，與每日提醒的「專案停滯」相同。 */
export const QUIET_DAYS = 21;

export type BriefProject = Pick<Project, "id" | "name" | "status" | "progress" | "health" | "health_at" | "headline" | "headline_at" | "decision_needed" | "next_milestone" | "target_date" | "parent_id"> & { last_activity_at?: string };
export type BriefBucket = "attention" | "ongoing" | "quiet" | "paused" | "done";
export interface BriefItem<T extends BriefProject> { project: T; children: T[]; light: Health | null }
export interface BriefBoardData<T extends BriefProject> { decisions: T[]; sections: Record<BriefBucket, BriefItem<T>[]> }

const LIGHT_RANK: Record<Health, number> = { off_track: 0, at_risk: 1, on_track: 2 };

/** 母專案看自己與子專案裡最差的燈號，否則收合之後子專案的紅燈會被藏起來。 */
export function worstLight(projects: BriefProject[]): Health | null {
  return projects.map((project) => healthState(project.health, project.health_at).level)
    .filter((level): level is Health => level !== null)
    .sort((a, b) => LIGHT_RANK[a] - LIGHT_RANK[b])[0] ?? null;
}

const idleDays = (project: BriefProject, now: number): number => {
  const at = project.last_activity_at ? parseServerDate(project.last_activity_at).getTime() : Number.NaN;
  return Number.isNaN(at) ? 0 : Math.floor((now - at) / 86_400_000);
};

export function briefBucket(item: BriefItem<BriefProject>, now: number): BriefBucket {
  const { project, children, light } = item;
  if (project.progress >= 100 && children.every((child) => child.progress >= 100)) return "done";
  // 有風險的一定要看得到，就算暫停或很久沒更新。
  if (light === "off_track" || light === "at_risk") return "attention";
  if (project.status === "paused") return "paused";
  return Math.min(...[project, ...children].map((entry) => idleDays(entry, now))) > QUIET_DAYS ? "quiet" : "ongoing";
}

/** 下一個關鍵日期：最近的未完成里程碑，沒有的話用目標日。 */
export function nextKeyDate(project: BriefProject): { date: string; title: string | null } | null {
  if (project.next_milestone?.due_date) return { date: project.next_milestone.due_date, title: project.next_milestone.title };
  return project.target_date ? { date: project.target_date, title: null } : null;
}

/** 1/15；離今天超過 10 個月或已過去超過 2 個月時加上年份，免得看錯年。 */
export function shortDate(date: string, today: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const diff = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000;
  return diff > 300 || diff < -60 ? `${year}/${month}/${day}` : `${month}/${day}`;
}

export function buildBriefBoard<T extends BriefProject>(projects: T[], now = Date.now()): BriefBoardData<T> {
  const ids = new Set(projects.map((project) => project.id));
  const byParent = new Map<string, T[]>();
  // 看不到母專案（或母專案被篩掉）的子專案照一般專案列出。
  for (const project of projects) if (project.parent_id && ids.has(project.parent_id)) byParent.set(project.parent_id, [...(byParent.get(project.parent_id) ?? []), project]);
  const sections: BriefBoardData<T>["sections"] = { attention: [], ongoing: [], quiet: [], paused: [], done: [] };
  for (const project of projects) {
    if (project.parent_id && ids.has(project.parent_id)) continue;
    const children = byParent.get(project.id) ?? [];
    const item = { project, children, light: worstLight([project, ...children]) };
    sections[briefBucket(item, now)].push(item);
  }
  const byDate = (a: BriefItem<T>, b: BriefItem<T>) => (nextKeyDate(a.project)?.date ?? "9999").localeCompare(nextKeyDate(b.project)?.date ?? "9999") || a.project.name.localeCompare(b.project.name, "zh-Hant");
  for (const list of Object.values(sections)) list.sort(byDate);
  sections.attention.sort((a, b) => LIGHT_RANK[a.light ?? "on_track"] - LIGHT_RANK[b.light ?? "on_track"] || byDate(a, b));
  return { decisions: projects.filter((project) => project.decision_needed), sections };
}

/** 結論寫好之後專案又有新動靜（給一分鐘誤差：發進度時會同時寫結論）。 */
export function headlineOutdated(project: BriefProject): boolean {
  if (!project.headline || !project.headline_at || !project.last_activity_at) return false;
  return parseServerDate(project.last_activity_at).getTime() - parseServerDate(project.headline_at).getTime() > 60_000;
}

/**
 * 結論填到一半以上才值得預設給主管看；剛上線還沒人填時，整頁「尚未填寫結論」比原本的清單更難用。
 * 只看會攤開顯示的專案（需要注意、進行中），收起來的不算。
 */
export function briefReady(projects: BriefProject[], now = Date.now()): boolean {
  const { sections } = buildBriefBoard(projects, now);
  const shown = [...sections.attention, ...sections.ongoing];
  return shown.length > 0 && shown.filter((item) => item.project.headline).length * 2 >= shown.length;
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
