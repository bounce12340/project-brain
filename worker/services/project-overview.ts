import type { Health } from "./project-health";
import type { ProjectChange } from "../../src/project-brief";
import type { ProjectPhase } from "../../src/project-phase";

/**
 * 主管版面與每週摘要共用的查詢：未完成的里程碑，以及最近幾天真的有變的事。
 * 專案 id 一律由呼叫端先過濾成這位使用者看得到的；用 json_each 傳，不受 D1 一次 100 個參數的限制。
 */
export interface OpenMilestone { project_id: string; title: string; due_date: string }

/** 每個專案有日期、還沒完成的里程碑，早的在前。 */
export async function openMilestones(db: D1Database, projectIds: string[]): Promise<OpenMilestone[]> {
  if (!projectIds.length) return [];
  // 數量有上限，但每個專案最近的那一個一定留著，否則整個專案的下一個日期會消失。
  const rows = (await db.prepare(`SELECT project_id,title,due_date FROM (
      SELECT project_id,title,COALESCE(end_date, due_date) AS due_date,position,ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY COALESCE(end_date, due_date), position) AS rn
      FROM milestones WHERE kind='milestone' AND done=0 AND COALESCE(end_date, due_date) IS NOT NULL AND project_id IN (SELECT value FROM json_each(?)))
    ORDER BY rn=1 DESC, due_date, position LIMIT 1000`).bind(JSON.stringify(projectIds)).all<OpenMilestone>()).results;
  return rows.sort((a, b) => a.due_date.localeCompare(b.due_date));
}

export const CHANGE_DAYS = 7;
const sqlTime = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ");

/** 最近 CHANGE_DAYS 天的變化：燈號改變、結論改寫、階段推進、完成的里程碑、新增、完成與封存的專案。重新確認而內容沒變的不算；補記過去的進度以紀錄上的時間為準。 */
export async function recentChanges(db: D1Database, projectIds: string[], now = Date.now()): Promise<ProjectChange[]> {
  if (!projectIds.length) return [];
  const ids = JSON.stringify(projectIds);
  const since = sqlTime(now - CHANGE_DAYS * 86_400_000);
  const mine = "IN (SELECT value FROM json_each(?))";
  const [health, projects, milestones] = await Promise.all([
    db.prepare(`SELECT p.id AS project_id,p.health AS current,p.health_at AS at,
        (SELECT pu.health FROM progress_updates pu WHERE pu.project_id=p.id AND pu.health IS NOT NULL AND pu.created_at<? ORDER BY pu.created_at DESC, pu.rowid DESC LIMIT 1) AS previous
      FROM projects p WHERE p.id ${mine} AND p.health IS NOT NULL AND datetime(p.health_at)>=?`).bind(since, ids, since).all<{ project_id: string; current: Health; previous: Health | null; at: string }>(),
    db.prepare(`SELECT id,headline,headline_changed_at,phase,phase_at,created_at,completed_at,archived_at,status FROM projects
      WHERE id ${mine} AND (datetime(headline_changed_at)>=? OR datetime(phase_at)>=? OR datetime(created_at)>=? OR datetime(completed_at)>=? OR datetime(archived_at)>=?)`).bind(ids, since, since, since, since, since)
      .all<{ id: string; headline: string | null; headline_changed_at: string | null; phase: ProjectPhase | null; phase_at: string | null; created_at: string; completed_at: string | null; archived_at: string | null; status: string }>(),
    db.prepare(`SELECT project_id,title,done_at AS at FROM milestones WHERE kind='milestone' AND done=1 AND datetime(done_at)>=? AND project_id ${mine} ORDER BY done_at`).bind(since, ids).all<{ project_id: string; title: string; at: string }>(),
  ]);
  const recent = (at: string | null) => at !== null && at.replace("T", " ").slice(0, 19) >= since;
  return [
    ...health.results.filter((row) => row.previous !== row.current).map((row): ProjectChange => ({ project_id: row.project_id, kind: "health", from: row.previous, to: row.current })),
    ...projects.results.flatMap((row): ProjectChange[] => [
      ...(recent(row.created_at) ? [{ project_id: row.id, kind: "created" } as const] : []),
      ...(row.phase && recent(row.phase_at) ? [{ project_id: row.id, kind: "phase", phase: row.phase } as const] : []),
      ...(row.headline && recent(row.headline_changed_at) ? [{ project_id: row.id, kind: "headline", text: row.headline } as const] : []),
      ...(recent(row.completed_at) ? [{ project_id: row.id, kind: "completed" } as const] : []),
      ...(row.status === "archived" && recent(row.archived_at) ? [{ project_id: row.id, kind: "archived" } as const] : []),
    ]),
    ...milestones.results.map((row): ProjectChange => ({ project_id: row.project_id, kind: "milestone", text: row.title })),
  ];
}
