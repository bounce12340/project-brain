import { Hono } from "hono";
import type { AppContext, ProjectAccess } from "../types";
import { createId, getProjectAccess, touchProject, writeAudit } from "../services/db";
import { optionalString, requiredString } from "../services/http";
import { canEditProgress, canViewFees, canViewProject } from "../services/permissions";
import { accessFrom, projectRows } from "./projects";
import { currentTaipeiQuarter, taipeiDate } from "../services/time";
import { recomputeAutoProgress } from "../services/auto-progress";
import { runAutomationRules } from "../services/automation";
import { projectInCompany } from "../services/workspace-scope";
import { regKeySince } from "../services/briefs";

export const generalRoutes = new Hono<AppContext>();

function placeholders(length: number): string {
  return Array.from({ length }, () => "?").join(",");
}

generalRoutes.get("/dashboard", async (c) => {
  const user = c.get("user");
  const visible = (await projectRows(c.env.DB, user.company_id)).filter((row) => canViewProject(user, accessFrom(row)));
  const ids = visible.map((row) => row.id);
  const today = taipeiDate();
  let overdue = 0;
  let updates: Record<string, unknown>[] = [];
  let enrollments: Record<string, unknown>[] = [];
  let fees: Record<string, unknown>[] = [];
  let licenseAlerts: Record<string, unknown>[] = [];
  const quarter = currentTaipeiQuarter();
  let keyResults = { completed: 0, total: 0 };
  // 這些查詢彼此獨立，只依賴上面算出的 ids／visible，因此一次併發送出。
  // 先前是逐一 await，等於每載入一次首頁就多付 4 趟 D1 往返的延遲。
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const feeIds = ids.length ? visible.filter((row) => canViewFees(user, accessFrom(row))).map((row) => row.id) : [];
  // 證照提醒給管理員與 QA：UIC 是 grp_qa，其他公司是自己類型為 qa 的組別。
  const qaIds = ids.length && (user.role === "admin" || user.group_id === "grp_qa" || user.group_type === "qa")
    ? visible.filter((row) => row.group_type === "qa").map((row) => row.id) : [];
  const inList = placeholders(ids.length);
  const [overdueResult, updateResult, enrollmentResult, feeResult, krCounts, licenseResult, todoCount, weekUpdates, nextMilestones, regActions] = await Promise.all([
    ids.length ? c.env.DB.prepare(`SELECT COUNT(*) AS value FROM milestones WHERE kind='milestone' AND done=0 AND COALESCE(end_date, due_date) < ? AND project_id IN (${inList})`).bind(today, ...ids).first<number>("value") : null,
    ids.length ? c.env.DB.prepare(`SELECT pu.*,p.name AS project_name,u.name AS author_name FROM progress_updates pu JOIN projects p ON p.id=pu.project_id JOIN users u ON u.id=pu.author_id WHERE pu.project_id IN (${inList}) ORDER BY pu.created_at DESC LIMIT 12`).bind(...ids).all<Record<string, unknown>>() : null,
    ids.length ? c.env.DB.prepare(`SELECT ce.record_date,ce.count,ce.project_id,p.name AS project_name,cs.target_n FROM clinical_enrollments ce JOIN projects p ON p.id=ce.project_id JOIN clinical_settings cs ON cs.project_id=p.id WHERE ce.project_id IN (${inList}) ORDER BY ce.record_date`).bind(...ids).all<Record<string, unknown>>() : null,
    feeIds.length ? c.env.DB.prepare(`SELECT substr(fee_date,1,7) AS month,currency,SUM(amount) AS total FROM bd_fees WHERE project_id IN (${placeholders(feeIds.length)}) GROUP BY month,currency ORDER BY month`).bind(...feeIds).all<Record<string, unknown>>() : null,
    ids.length ? c.env.DB.prepare(`SELECT COUNT(*) AS total,SUM(CASE WHEN status='完成' THEN 1 ELSE 0 END) AS completed FROM key_results WHERE quarter=? AND project_id IN (${inList})`).bind(quarter, ...ids).first<{ completed: number | null; total: number }>() : null,
    qaIds.length ? c.env.DB.prepare(`SELECT l.id,l.name,l.subject,l.expires_at,l.status,p.id AS project_id,p.name AS project_name FROM licenses l JOIN projects p ON p.id=l.project_id WHERE l.status!='已停用' AND l.expires_at<=? AND l.project_id IN (${placeholders(qaIds.length)}) ORDER BY l.expires_at`).bind(addDaysForDashboard(today, 90), ...qaIds).all<Record<string, unknown>>() : null,
    c.env.DB.prepare("SELECT COUNT(*) AS value FROM todos WHERE user_id=? AND done=0 AND due_date=?").bind(user.id, today).first<number>("value"),
    ids.length ? c.env.DB.prepare(`SELECT COUNT(*) AS value FROM progress_updates WHERE created_at>=? AND project_id IN (${inList})`).bind(weekAgo, ...ids).first<number>("value") : 0,
    // 每個專案最近的一個未完成里程碑，主管摘要的「下一關鍵」用。
    ids.length ? c.env.DB.prepare(`SELECT project_id,title,due_date FROM (SELECT project_id,title,COALESCE(end_date, due_date) AS due_date,ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY COALESCE(end_date, due_date), position) AS rn FROM milestones WHERE kind='milestone' AND done=0 AND COALESCE(end_date, due_date) IS NOT NULL AND project_id IN (${inList})) WHERE rn=1`).bind(...ids).all<{ project_id: string; title: string; due_date: string }>() : null,
    c.env.DB.prepare("SELECT id,brief_title,brief_impact,brief_action,entry_date,brief_stale_at,COUNT(*) OVER () AS total FROM reg_entries WHERE company_id=? AND status='published' AND brief_confirmed=1 AND impact_level='action' AND entry_date>=? ORDER BY entry_date DESC, created_at DESC LIMIT 3").bind(user.company_id, regKeySince(today)).all<{ total: number } & Record<string, unknown>>(),
  ]);
  const nextByProject = new Map((nextMilestones?.results ?? []).map((row) => [row.project_id, { title: row.title, due_date: row.due_date }]));
  overdue = overdueResult ?? 0;
  updates = updateResult?.results ?? [];
  enrollments = enrollmentResult?.results ?? [];
  fees = feeResult?.results ?? [];
  licenseAlerts = licenseResult?.results ?? [];
  keyResults = { completed: Number(krCounts?.completed ?? 0), total: Number(krCounts?.total ?? 0) };
  const groupStatus = new Map<string, Record<string, number | string>>();
  for (const project of visible) {
    const item = groupStatus.get(project.group_id) ?? { group: project.group_name, active: 0, paused: 0, done: 0, archived: 0 };
    item[project.status] = Number(item[project.status]) + 1;
    groupStatus.set(project.group_id, item);
  }
  return c.json({
    kpis: { active_projects: visible.filter((row) => row.status === "active").length, overdue_milestones: overdue, today_todos: todoCount ?? 0, week_updates: weekUpdates ?? 0 },
    // member_ids 給「只看我負責的」用。專案清單端點本來就回這個欄位，不是新的暴露。
    projects: visible.map(({ member_ids_csv, ...row }) => ({ ...row, member_ids: member_ids_csv?.split(",").filter(Boolean) ?? [], next_milestone: nextByProject.get(row.id) ?? null })), recent_updates: updates,
    // 需行動的法規：儀表板只放前 3 則，總數讓畫面知道還有幾則。
    regulations: { total: regActions.results[0]?.total ?? 0, items: regActions.results.map(({ total: _total, ...item }) => item) },
    charts: { group_status: [...groupStatus.values()], clinical_enrollments: enrollments, bd_fees: fees },
    v6: { quarter, key_results: keyResults, license_alerts: licenseAlerts },
  });
});

function addDaysForDashboard(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

generalRoutes.get("/metadata", async (c) => {
  const [groups, templates, users] = await Promise.all([
    // 組別與成員只列自己公司的。
    c.env.DB.prepare("SELECT id,name,type FROM groups WHERE company_id=? ORDER BY name").bind(c.get("user").company_id).all(),
    // 階段範本也是每家公司各自的。
    c.env.DB.prepare("SELECT * FROM stage_templates WHERE company_id=? ORDER BY name").bind(c.get("user").company_id).all(),
    c.env.DB.prepare("SELECT u.id,u.name,u.email,u.role,u.group_id FROM users u JOIN groups g ON g.id=u.group_id WHERE u.is_active=1 AND g.company_id=? ORDER BY u.name").bind(c.get("user").company_id).all(),
  ]);
  return c.json({ groups: groups.results, templates: templates.results, users: users.results });
});

generalRoutes.get("/todos", async (c) => {
  const result = await c.env.DB.prepare("SELECT t.*,p.name AS project_name FROM todos t LEFT JOIN projects p ON p.id=t.project_id WHERE t.user_id=? ORDER BY t.done,t.due_date,t.created_at DESC").bind(c.get("user").id).all();
  return c.json({ todos: result.results });
});

generalRoutes.post("/todos", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const title = requiredString(body, "title");
  if (!title) return c.json({ error: "請輸入待辦事項" }, 422);
  const projectId = optionalString(body, "project_id");
  if (projectId) {
    const access = await getProjectAccess(c.env.DB, projectId);
    if (!access || !(await projectInCompany(c.env.DB, projectId, c.get("user").company_id)) || !canEditProgress(c.get("user"), access)) return c.json({ error: "無法關聯此專案" }, 403);
  }
  const id = createId("todo");
  await c.env.DB.prepare("INSERT INTO todos (id,user_id,title,due_date,project_id) VALUES (?,?,?,?,?)").bind(id, c.get("user").id, title, optionalString(body, "due_date"), projectId).run();
  if (projectId) {
    await touchProject(c.env.DB, projectId);
    const progress = await recomputeAutoProgress(c.env.DB, projectId, c.get("user").id);
    if (progress?.changed) await runAutomationRules(c.env.DB, c.get("user").id, projectId, [{ type: "progress_reached", previousProgress: progress.previous, progress: progress.progress }]);
  }
  return c.json({ id }, 201);
});

generalRoutes.patch("/todos/:id", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const current = await c.env.DB.prepare("SELECT * FROM todos WHERE id=? AND user_id=?").bind(c.req.param("id"), c.get("user").id).first<{ title: string; due_date: string | null; project_id: string | null; done: number }>();
  if (!current) return c.json({ error: "找不到待辦事項" }, 404);
  const done = "done" in body ? (body.done ? 1 : 0) : current.done;
  const nextProjectId = "project_id" in body ? optionalString(body, "project_id") : current.project_id;
  if (nextProjectId) {
    const access = await getProjectAccess(c.env.DB, nextProjectId);
    if (!access || !(await projectInCompany(c.env.DB, nextProjectId, c.get("user").company_id)) || !canEditProgress(c.get("user"), access)) return c.json({ error: "無法關聯此專案" }, 403);
  }
  await c.env.DB.prepare("UPDATE todos SET title=?,due_date=?,project_id=?,done=?,done_at=? WHERE id=? AND user_id=?")
    .bind(optionalString(body, "title") ?? current.title, "due_date" in body ? optionalString(body, "due_date") : current.due_date, nextProjectId, done, done ? new Date().toISOString() : null, c.req.param("id"), c.get("user").id).run();
  let projectProgress: number | undefined;
  for (const projectId of new Set([current.project_id, nextProjectId].filter((value): value is string => !!value))) {
    await touchProject(c.env.DB, projectId);
    const progress = await recomputeAutoProgress(c.env.DB, projectId, c.get("user").id, projectId === nextProjectId && !current.done && done ? `完成待辦「${current.title}」` : undefined);
    if (projectId === nextProjectId) projectProgress = progress?.progress;
    if (progress?.changed) await runAutomationRules(c.env.DB, c.get("user").id, projectId, [{ type: "progress_reached", previousProgress: progress.previous, progress: progress.progress }]);
  }
  return c.json({ ok: true, project_progress: projectProgress });
});

generalRoutes.delete("/todos/:id", async (c) => {
  const current = await c.env.DB.prepare("SELECT project_id FROM todos WHERE id=? AND user_id=?").bind(c.req.param("id"), c.get("user").id).first<{ project_id: string | null }>();
  await c.env.DB.prepare("DELETE FROM todos WHERE id=? AND user_id=?").bind(c.req.param("id"), c.get("user").id).run();
  if (current?.project_id) {
    await touchProject(c.env.DB, current.project_id);
    const progress = await recomputeAutoProgress(c.env.DB, current.project_id, c.get("user").id);
    if (progress?.changed) await runAutomationRules(c.env.DB, c.get("user").id, current.project_id, [{ type: "progress_reached", previousProgress: progress.previous, progress: progress.progress }]);
  }
  return c.json({ ok: true });
});

generalRoutes.get("/notifications", async (c) => {
  const result = await c.env.DB.prepare("SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100").bind(c.get("user").id).all();
  const unread = await c.env.DB.prepare("SELECT COUNT(*) AS value FROM notifications WHERE user_id=? AND read=0").bind(c.get("user").id).first<number>("value");
  return c.json({ notifications: result.results, unread: unread ?? 0 });
});

generalRoutes.post("/notifications/:id/read", async (c) => {
  await c.env.DB.prepare("UPDATE notifications SET read=1 WHERE id=? AND user_id=?").bind(c.req.param("id"), c.get("user").id).run();
  return c.json({ ok: true });
});

generalRoutes.post("/notifications/read-all", async (c) => {
  await c.env.DB.prepare("UPDATE notifications SET read=1 WHERE user_id=?").bind(c.get("user").id).run();
  return c.json({ ok: true });
});

const DISPLAY_NAME_MAX = 40;

/** 自己的顯示名稱：去頭尾空白、連續空白併成一個。回傳錯誤訊息或整理好的名稱。 */
function cleanDisplayName(value: unknown): { error: string } | { name: string } {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
  if (!name) return { error: "名稱不能空白" };
  if ([...name].length > DISPLAY_NAME_MAX) return { error: `名稱不能超過 ${DISPLAY_NAME_MAX} 個字` };
  return { name };
}

/**
 * 使用者自己能改的資料：顯示名稱與每日提醒信。Email、組別、角色會影響登入與權限，只有管理員能改。
 * 名稱不能和別人重複：批次匯入與指派負責人都靠名稱對人。
 */
generalRoutes.patch("/profile", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const user = c.get("user");
  if ("name" in body) {
    const cleaned = cleanDisplayName(body.name);
    if ("error" in cleaned) return c.json({ error: cleaned.error }, 422);
    if (cleaned.name !== user.name) {
      const taken = await c.env.DB.prepare("SELECT 1 FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id<>? AND g.company_id=? AND lower(trim(u.name))=lower(?)").bind(user.id, user.company_id, cleaned.name).first();
      if (taken) return c.json({ error: `已經有人叫「${cleaned.name}」，請換一個名稱（例如加上姓氏）` }, 409);
      await c.env.DB.prepare("UPDATE users SET name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(cleaned.name, user.id).run();
      await writeAudit(c.env.DB, user, "update", "user", user.id, `顯示名稱由「${user.name}」改為「${cleaned.name}」`);
    }
  }
  if ("email_notifications" in body) {
    const enabled = body.email_notifications === true || body.email_notifications === 1 ? 1 : 0;
    await c.env.DB.prepare("UPDATE users SET email_notifications=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(enabled, user.id).run();
  }
  return c.json({ ok: true });
});
