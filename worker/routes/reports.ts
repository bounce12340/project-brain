import { Hono } from "hono";
import type { AppContext } from "../types";
import { getProjectAccess } from "../services/db";
import { optionalString, requiredString } from "../services/http";
import { llmChat, parseLooseJson } from "../services/llm";
import { webSearch, webSearchEndpoint } from "../services/web-search";
import { canEditProgress, canViewFees, canViewProject } from "../services/permissions";
import { MINE_SCOPE, canGenerateReport, canReadReport, generateReport, regenerateWeeklyReports } from "../services/reports";
import { groupInCompany } from "../services/tenant";
import { reportPeriod, taipeiDate, type ReportPeriodPreset } from "../services/time";
import { accessFrom, projectRows } from "./projects";
import { createId } from "../services/db";
import { aiLanguageInstruction, draftFallback, normalizeAiLang, scheduleReason, taskFallback, type AiLang } from "../services/ai-language";
import { analyzeProjectRisk } from "../services/project-risk";
import { draftProjectBrief, draftRegBrief, visibleProjectIds } from "../services/briefs";
import { canManageRegwatch } from "../services/regwatch";
import { buildProgressLinksPrompt, progressLinksFallback, sanitizeProgressLinks, type ProgressLinkEvent, type ProgressLinkTask } from "../services/progress-links";
import { MAX_CONTEXT_PROJECTS, MAX_HISTORY_TURNS, buildAssistantPrompt, buildPlanPrompt, type AssistantProjectSummary } from "../services/assistant";
import { sanitizePlan } from "../../src/ai-plan";
import { MAX_BRIEF, assistantContext, executeAssistantAction, loadProjectForAgent, proposeAction, runAssistantTurn, runOrganizeTurn } from "../services/ai-agent";
import { ToolCallingUnavailable, llmEndpoint, type LlmRole } from "../services/llm";
import { ToolError } from "../mcp/protocol";
import { resolveProject, type ToolContext } from "../mcp/tools";
import { AiQuotaError, chargeAiCall, chargeOrQuotaResponse, companyGroupIds, projectInCompany } from "../services/ai-tenant";

export const reportsRoutes = new Hono<AppContext>();

function placeholders(length: number): string { return Array.from({ length }, () => "?").join(","); }

reportsRoutes.get("/summary", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  const group = c.req.query("group");
  if (!from || !to) return c.json({ error: "請提供報表起訖日" }, 422);
  const user = c.get("user");
  const companyGroups = new Set((await c.env.DB.prepare("SELECT id FROM groups WHERE company_id=?").bind(user.company_id).all<{ id: string }>()).results.map((row) => row.id));
  // 只算自己公司的專案（組別屬於自己公司）；其餘的可見性判斷照舊。
  const visibleRows = (await projectRows(c.env.DB, user.company_id)).filter((row) => companyGroups.has(row.group_id) && canViewProject(user, accessFrom(row)) && (!group || row.group_id === group));
  const ids = visibleRows.map((row) => row.id);
  if (!ids.length) return c.json({ projects: [], totals: { completed_tasks: 0, enrollments: 0, bd_events: 0 }, fees: [] });
  const marks = placeholders(ids.length);
  const [updates, tasks, enrollments, events] = await Promise.all([
    c.env.DB.prepare(`SELECT project_id,MIN(progress_snapshot) AS first_progress,MAX(progress_snapshot) AS last_progress,COUNT(*) AS updates FROM progress_updates WHERE date(created_at) BETWEEN ? AND ? AND project_id IN (${marks}) GROUP BY project_id`).bind(from, to, ...ids).all<Record<string, unknown>>(),
    c.env.DB.prepare(`SELECT t.project_id,COUNT(*) AS count FROM tasks t JOIN stages s ON s.id=t.stage_id WHERE date(t.updated_at) BETWEEN ? AND ? AND (s.name LIKE '%完成%' OR s.name LIKE '%結案%') AND t.project_id IN (${marks}) GROUP BY t.project_id`).bind(from, to, ...ids).all<Record<string, unknown>>(),
    c.env.DB.prepare(`SELECT project_id,SUM(count) AS count FROM clinical_enrollments WHERE record_date BETWEEN ? AND ? AND project_id IN (${marks}) GROUP BY project_id`).bind(from, to, ...ids).all<Record<string, unknown>>(),
    c.env.DB.prepare(`SELECT bc.project_id,COUNT(*) AS count FROM bd_case_events e JOIN bd_cases bc ON bc.id=e.case_id WHERE e.event_date BETWEEN ? AND ? AND bc.project_id IN (${marks}) GROUP BY bc.project_id`).bind(from, to, ...ids).all<Record<string, unknown>>(),
  ]);
  const feeIds = visibleRows.filter((row) => canViewFees(user, accessFrom(row))).map((row) => row.id);
  const fees = feeIds.length ? (await c.env.DB.prepare(`SELECT project_id,currency,SUM(amount) AS total FROM bd_fees WHERE fee_date BETWEEN ? AND ? AND project_id IN (${placeholders(feeIds.length)}) GROUP BY project_id,currency`).bind(from, to, ...feeIds).all<Record<string, unknown>>()).results : [];
  const byId = (rows: Record<string, unknown>[]) => new Map(rows.map((row) => [String(row.project_id), row]));
  const updateMap = byId(updates.results); const taskMap = byId(tasks.results); const enrollmentMap = byId(enrollments.results); const eventMap = byId(events.results);
  const projects = visibleRows.map((row) => ({ id: row.id, name: row.name, group_name: row.group_name, progress: row.progress, progress_change: Number(updateMap.get(row.id)?.last_progress ?? row.progress) - Number(updateMap.get(row.id)?.first_progress ?? row.progress), updates: Number(updateMap.get(row.id)?.updates ?? 0), completed_tasks: Number(taskMap.get(row.id)?.count ?? 0), enrollments: Number(enrollmentMap.get(row.id)?.count ?? 0), bd_events: Number(eventMap.get(row.id)?.count ?? 0) }));
  return c.json({ projects, totals: { completed_tasks: projects.reduce((sum, row) => sum + row.completed_tasks, 0), enrollments: projects.reduce((sum, row) => sum + row.enrollments, 0), bd_events: projects.reduce((sum, row) => sum + row.bd_events, 0) }, fees });
});

reportsRoutes.get("/ai", async (c) => {
  const user = c.get("user");
  // 非管理員：自己的個人報告，加上（非實習生才有）自己組別的非保密報告。
  const groupScope = user.role === "intern" ? "" : " OR (ar.scope=? AND ar.include_private=0)";
  const statement = user.role === "admin"
    ? c.env.DB.prepare("SELECT ar.*,CASE ar.scope WHEN 'all' THEN '全公司' WHEN 'mine' THEN '個人：'||COALESCE(ou.name,'') ELSE g.name END AS scope_name FROM ai_reports ar LEFT JOIN groups g ON g.id=ar.scope LEFT JOIN users ou ON ou.id=ar.owner_user_id WHERE ar.company_id=? ORDER BY ar.created_at DESC LIMIT 50").bind(user.company_id)
    : c.env.DB.prepare(`SELECT ar.*,CASE ar.scope WHEN 'all' THEN '全公司' WHEN 'mine' THEN '個人：'||COALESCE(ou.name,'') ELSE g.name END AS scope_name FROM ai_reports ar LEFT JOIN groups g ON g.id=ar.scope LEFT JOIN users ou ON ou.id=ar.owner_user_id WHERE ar.company_id=? AND ((ar.scope='mine' AND ar.owner_user_id=?)${groupScope}) ORDER BY ar.created_at DESC LIMIT 50`).bind(...(user.role === "intern" ? [user.company_id, user.id] : [user.company_id, user.id, user.group_id]));
  const result = await statement.all();
  return c.json({ reports: result.results });
});

reportsRoutes.get("/ai/:id", async (c) => {
  const report = await c.env.DB.prepare("SELECT ar.*,CASE ar.scope WHEN 'all' THEN '全公司' WHEN 'mine' THEN '個人：'||COALESCE(ou.name,'') ELSE g.name END AS scope_name FROM ai_reports ar LEFT JOIN groups g ON g.id=ar.scope LEFT JOIN users ou ON ou.id=ar.owner_user_id WHERE ar.id=? AND ar.company_id=?")
    .bind(c.req.param("id"), c.get("user").company_id).first<Record<string, unknown> & { scope: string; include_private: number }>();
  if (!report) return c.json({ error: "找不到報告" }, 404);
  if (!canReadReport(c.get("user"), report)) return c.json({ error: "沒有報告讀取權限" }, 403);
  return c.json({ report });
});

const reportPresets = new Set<ReportPeriodPreset>(["this-week", "last-week", "this-month", "last-month"]);

reportsRoutes.post("/ai/generate", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const scope = requiredString(body, "scope");
  const preset = requiredString(body, "period") as ReportPeriodPreset | undefined;
  const includePrivate = body.include_private === true;
  if (!scope || !preset || !reportPresets.has(preset)) return c.json({ error: "請選擇組別與報告期間" }, 422);
  const user = c.get("user");
  if (!canGenerateReport(user, scope, includePrivate)) return c.json({ error: "沒有此範圍的報告產生權限" }, 403);
  if (scope !== "all" && scope !== MINE_SCOPE) {
    const group = await groupInCompany(c.env.DB, scope, user.company_id);
    if (!group) return c.json({ error: "找不到組別" }, 404);
  }
  const quota = await chargeOrQuotaResponse(c.env, user.company_id);
  if (quota) return c.json({ error: quota }, 429);
  const period = reportPeriod(preset);
  const generated = await generateReport(c.env, { companyId: user.company_id, start: period.start, end: period.end, scope, periodType: period.periodType, includePrivate, ownerUserId: scope === MINE_SCOPE ? user.id : undefined });
  const report = await c.env.DB.prepare("SELECT ar.*,CASE ar.scope WHEN 'all' THEN '全公司' WHEN 'mine' THEN '個人：'||COALESCE(ou.name,'') ELSE g.name END AS scope_name FROM ai_reports ar LEFT JOIN groups g ON g.id=ar.scope LEFT JOIN users ou ON ou.id=ar.owner_user_id WHERE ar.id=?")
    .bind(generated.id).first();
  return c.json({ report, fallback: generated.fallback }, 201);
});

reportsRoutes.post("/ai/regenerate", async (c) => {
  if (c.get("user").role !== "admin") return c.json({ error: "僅限管理員" }, 403);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const start = requiredString(body, "period_start");
  const end = requiredString(body, "period_end");
  const quota = await chargeOrQuotaResponse(c.env, c.get("user").company_id);
  if (quota) return c.json({ error: quota }, 429);
  const result = await regenerateWeeklyReports(c.env, start && end ? { start, end } : undefined, [c.get("user").company_id]);
  return c.json(result);
});

export const aiRoutes = new Hono<AppContext>();

// 所有會呼叫語言模型的 /api/ai 端點共用的公司防線：
// 1. 請求帶的專案或任務必須屬於登入者的公司（別家公司的和不存在一樣回「找不到」），不靠後面的權限判斷。
// 2. 每次呼叫算進公司的每日 AI 用量，超過上限回 429 與說明。
aiRoutes.use("*", async (c, next) => {
  if (c.req.method !== "POST" || c.req.path.endsWith("/agent/execute")) return next();
  const user = c.get("user");
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const projectId = typeof body.project_id === "string" ? body.project_id.trim() : "";
  if (projectId && !(await projectInCompany(c.env.DB, projectId, user.company_id))) return c.json({ error: "找不到專案" }, 404);
  const taskId = typeof body.task_id === "string" ? body.task_id.trim() : "";
  if (taskId) {
    const inCompany = await c.env.DB.prepare("SELECT 1 AS found FROM tasks t JOIN projects p ON p.id=t.project_id JOIN groups g ON g.id=p.group_id WHERE t.id=? AND g.company_id=?").bind(taskId, user.company_id).first();
    if (!inCompany) return c.json({ error: "找不到任務" }, 404);
  }
  try { await chargeAiCall(c.env, user.company_id); } catch (error) {
    if (error instanceof AiQuotaError) return c.json({ error: error.message }, 429);
    throw error;
  }
  return next();
});

aiRoutes.post("/progress-links", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const projectId = requiredString(body, "project_id");
  const content = requiredString(body, "content");
  const lang = normalizeAiLang(body.lang);
  if (!projectId || !content) return c.json({ error: "請提供專案與進度內容" }, 422);
  const access = await getProjectAccess(c.env.DB, projectId);
  if (!access) return c.json({ error: "找不到專案" }, 404);
  if (!canEditProgress(c.get("user"), access)) return c.json({ error: "沒有編輯權限" }, 403);
  try {
    const [taskRows, stageRows, eventRows] = await Promise.all([
      c.env.DB.prepare(`
        SELECT t.id,t.title,s.name AS stage_name
        FROM tasks t JOIN stages s ON s.id=t.stage_id
        WHERE t.project_id=? AND t.done=0
        ORDER BY s.position,t.position,t.created_at
      `).bind(projectId).all<ProgressLinkTask>(),
      c.env.DB.prepare("SELECT id,name FROM stages WHERE project_id=? ORDER BY position").bind(projectId).all<{ id: string; name: string }>(),
      c.env.DB.prepare("SELECT title,due_date AS event_date,end_date FROM milestones WHERE project_id=? AND kind='event' ORDER BY due_date").bind(projectId).all<ProgressLinkEvent>(),
    ]);
    const stages = stageRows.results.map((stage) => stage.name);
    const text = await llmChat(c.env, [
      { role: "system", content: buildProgressLinksPrompt(lang) },
      { role: "user", content: JSON.stringify({ today: taipeiDate(), progress: content, unfinished_tasks: taskRows.results, stages, progress_update_id: requiredString(body, "progress_update_id") }) },
    ], { json: true });
    const parsed = parseLooseJson<Record<string, unknown>>(text);
    if (!parsed || !Array.isArray(parsed.complete) || !Array.isArray(parsed.create) || !Array.isArray(parsed.milestones) || (parsed.events !== undefined && !Array.isArray(parsed.events)) || !Array.isArray(parsed.dates)) throw new Error("AI 任務連動格式不正確");
    return c.json({ ...sanitizeProgressLinks(parsed, taskRows.results, stages, content, taipeiDate(), eventRows.results), fallback: false });
  } catch (error) {
    console.error(JSON.stringify({ message: "進度任務建議降級", project_id: projectId, error: error instanceof Error ? error.message : String(error) }));
    return c.json(progressLinksFallback());
  }
});

aiRoutes.post("/draft-update", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const rawText = requiredString(body, "raw_text");
  const projectId = requiredString(body, "project_id");
  const lang = normalizeAiLang(body.lang);
  if (!rawText || !projectId) return c.json({ error: "請提供雜記與專案" }, 422);
  const access = await getProjectAccess(c.env.DB, projectId);
  if (!access) return c.json({ error: "找不到專案" }, 404);
  if (!canViewProject(c.get("user"), access) || !canEditProgress(c.get("user"), access)) return c.json({ error: "沒有編輯權限" }, 403);
  try {
    const draft = await llmChat(c.env, [
      { role: "system", content: `${aiLanguageInstruction(lang)} Organize the notes as Markdown with exactly three sections covering progress, risks or blockers, and next steps. Use bullet points, do not invent facts, and output only the draft.` },
      { role: "user", content: rawText },
    ]);
    return c.json({ draft });
  } catch (error) {
    console.error(JSON.stringify({ message: "AI 快寫降級", error: error instanceof Error ? error.message : String(error) }));
    return c.json({ draft: draftFallback(rawText, lang), fallback: true });
  }
});

/** 風險分析帶多少專案背景給 AI。 */
interface ScheduleSuggestion { task_id: string; start_date: string; due_date: string; reason: string }

function isDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
}

aiRoutes.post("/task-summary", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const taskId = requiredString(body, "task_id");
  const lang = normalizeAiLang(body.lang);
  if (!taskId) return c.json({ error: "請提供任務" }, 422);
  const task = await c.env.DB.prepare("SELECT t.*,s.name AS stage_name FROM tasks t JOIN stages s ON s.id=t.stage_id WHERE t.id=?").bind(taskId).first<Record<string, unknown>>();
  if (!task) return c.json({ error: "找不到任務" }, 404);
  const access = await getProjectAccess(c.env.DB, String(task.project_id));
  if (!access || !canViewProject(c.get("user"), access)) return c.json({ error: "沒有檢視權限" }, 403);
  const comments = await c.env.DB.prepare("SELECT u.name,tc.content,tc.created_at FROM task_comments tc JOIN users u ON u.id=tc.author_id WHERE tc.task_id=? ORDER BY tc.created_at").bind(taskId).all();
  const source = JSON.stringify({ task, comments: comments.results });
  try {
    const text = await llmChat(c.env, [
      { role: "system", content: `${aiLanguageInstruction(lang)} Return JSON only: {summary:string, unresolved:string[]}. Limit summary to three sentences; unresolved lists open items. Do not invent facts.` },
      { role: "user", content: source },
    ], { json: true });
    const parsed = parseLooseJson<{ summary?: unknown; unresolved?: unknown }>(text);
    if (parsed && typeof parsed.summary === "string" && Array.isArray(parsed.unresolved) && parsed.unresolved.every((item) => typeof item === "string")) return c.json({ summary: parsed.summary, unresolved: parsed.unresolved, fallback: false });
    throw new Error("AI 摘要格式不正確");
  } catch (error) {
    console.error(JSON.stringify({ message: "任務摘要降級", task_id: taskId, error: error instanceof Error ? error.message : String(error) }));
    return c.json({ ...taskFallback(task, comments.results.length, lang), fallback: true });
  }
});

aiRoutes.post("/project-risk", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const projectId = requiredString(body, "project_id");
  const lang = normalizeAiLang(body.lang);
  if (!projectId) return c.json({ error: "請提供專案" }, 422);
  const access = await getProjectAccess(c.env.DB, projectId);
  if (!access) return c.json({ error: "找不到專案" }, 404);
  if (!canViewProject(c.get("user"), access) || !canEditProgress(c.get("user"), access)) return c.json({ error: "沒有分析權限" }, 403);
  const outcome = await analyzeProjectRisk(c.env, projectId, lang);
  if (!outcome) return c.json({ error: "找不到專案" }, 404);
  const { saved: _saved, ...result } = outcome;
  return c.json(result);
});

/** 起草專案的主管摘要。只回傳草稿，使用者確認後才經 PUT /projects/:id/brief 寫入。 */
aiRoutes.post("/project-brief", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const projectId = requiredString(body, "project_id");
  if (!projectId) return c.json({ error: "請提供專案" }, 422);
  const user = c.get("user");
  const access = await getProjectAccess(c.env.DB, projectId, user);
  if (!access || !canViewProject(user, access)) return c.json({ error: "找不到專案" }, 404);
  if (!canEditProgress(user, access)) return c.json({ error: "沒有編輯權限" }, 403);
  try {
    const draft = await draftProjectBrief(c.env, projectId, normalizeAiLang(body.lang));
    return draft ? c.json(draft) : c.json({ error: "找不到專案" }, 404);
  } catch (error) {
    console.error(JSON.stringify({ message: "專案摘要起草失敗", project_id: projectId, error: error instanceof Error ? error.message : String(error) }));
    return c.json({ error: "AI 暫時無法起草，請自行填寫或稍後再試" }, 503);
  }
});

/** 重新起草一則法規的主管摘要（存成待確認；已確認的不會被覆蓋，只回傳草稿）。 */
aiRoutes.post("/reg-brief", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const entryId = requiredString(body, "entry_id");
  if (!entryId) return c.json({ error: "請提供法規動態" }, 422);
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可維護法規動態" }, 403);
  try {
    const draft = await draftRegBrief(c.env, entryId, user.company_id);
    if (!draft) return c.json({ error: "找不到法規動態" }, 404);
    // 存下來的連結不動；回給畫面的只留這位使用者看得到的，否則存檔時會因為看不到的專案被擋。
    return c.json({ ...draft, project_ids: await visibleProjectIds(c.env.DB, draft.project_ids, user) });
  } catch (error) {
    console.error(JSON.stringify({ message: "法規摘要起草失敗", entry_id: entryId, error: error instanceof Error ? error.message : String(error) }));
    return c.json({ error: "AI 暫時無法起草，請自行填寫或稍後再試" }, 503);
  }
});

function validateSuggestions(
  suggestions: unknown,
  tasks: Array<{ id: string; start_date: string | null; due_date: string | null }>,
  edges: Array<{ task_id: string; depends_on_task_id: string }>,
  projectStart: string,
  projectEnd: string,
): ScheduleSuggestion[] {
  if (!Array.isArray(suggestions)) return [];
  const taskIds = new Set(tasks.map((task) => task.id));
  const parsed = suggestions.filter((item): item is ScheduleSuggestion => {
    if (typeof item !== "object" || item === null) return false;
    const row = item as Record<string, unknown>;
    return typeof row.task_id === "string" && taskIds.has(row.task_id) && isDate(row.start_date) && isDate(row.due_date) && typeof row.reason === "string" && row.start_date >= projectStart && row.due_date <= projectEnd && row.start_date <= row.due_date;
  });
  const dates = new Map(tasks.map((task) => [task.id, { start: task.start_date, due: task.due_date }]));
  for (const item of parsed) dates.set(item.task_id, { start: item.start_date, due: item.due_date });
  return parsed.filter((item) => edges.filter((edge) => edge.task_id === item.task_id).every((edge) => {
    const prerequisite = dates.get(edge.depends_on_task_id);
    return !prerequisite?.due || prerequisite.due <= item.start_date;
  }));
}

aiRoutes.post("/schedule-suggest", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const projectId = requiredString(body, "project_id");
  const lang = normalizeAiLang(body.lang);
  if (!projectId) return c.json({ error: "請提供專案" }, 422);
  const access = await getProjectAccess(c.env.DB, projectId);
  if (!access) return c.json({ error: "找不到專案" }, 404);
  if (!canEditProgress(c.get("user"), access)) return c.json({ error: "沒有排程權限" }, 403);
  const project = await c.env.DB.prepare("SELECT id,name,start_date,target_date FROM projects WHERE id=?").bind(projectId).first<{ id: string; name: string; start_date: string | null; target_date: string | null }>();
  if (!project?.start_date || !project.target_date) return c.json({ error: "請先設定專案起訖日" }, 422);
  const tasks = await c.env.DB.prepare("SELECT id,title,start_date,due_date,created_at,stage_id FROM tasks WHERE project_id=? ORDER BY created_at").bind(projectId).all<{ id: string; title: string; start_date: string | null; due_date: string | null; created_at: string; stage_id: string }>();
  const edges = await c.env.DB.prepare("SELECT td.task_id,td.depends_on_task_id FROM task_dependencies td JOIN tasks t ON t.id=td.task_id WHERE t.project_id=?").bind(projectId).all<{ task_id: string; depends_on_task_id: string }>();
  if (body.apply === true) {
    const valid = validateSuggestions(body.suggestions, tasks.results, edges.results, project.start_date, project.target_date);
    if (!Array.isArray(body.suggestions) || valid.length !== body.suggestions.length) return c.json({ error: "排程建議超出專案日期或違反依賴先後" }, 422);
    if (valid.length) await c.env.DB.batch(valid.map((item) => c.env.DB.prepare("UPDATE tasks SET start_date=?,due_date=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?").bind(item.start_date, item.due_date, item.task_id, projectId)));
    await c.env.DB.prepare("UPDATE projects SET last_activity_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(projectId).run();
    return c.json({ applied: valid.length, suggestions: valid, fallback: false });
  }
  let suggestions: ScheduleSuggestion[] = [];
  let fallback = false;
  try {
    const text = await llmChat(c.env, [
      { role: "system", content: `${aiLanguageInstruction(lang)} Propose dates for tasks that have no schedule. Return JSON only: {suggestions:[{task_id,start_date,due_date,reason}]}. Dates must be within the project range, and each prerequisite due_date must be no later than the dependent task start_date.` },
      { role: "user", content: JSON.stringify({ project, tasks: tasks.results, dependencies: edges.results }) },
    ], { json: true });
    const parsed = parseLooseJson<{ suggestions?: unknown }>(text);
    suggestions = validateSuggestions(parsed?.suggestions, tasks.results, edges.results, project.start_date, project.target_date);
    if (!suggestions.length && tasks.results.some((task) => !task.start_date || !task.due_date)) throw new Error("AI 排程沒有有效建議");
  } catch (error) {
    fallback = true;
    let cursor = project.start_date;
    const raw = tasks.results.filter((task) => !task.start_date || !task.due_date).map((task) => {
      const startDate = task.start_date ?? cursor;
      const due = task.due_date ?? new Date(Math.min(new Date(`${project.target_date}T00:00:00Z`).getTime(), new Date(`${startDate}T00:00:00Z`).getTime() + 2 * 86_400_000)).toISOString().slice(0, 10);
      cursor = new Date(Math.min(new Date(`${project.target_date}T00:00:00Z`).getTime(), new Date(`${due}T00:00:00Z`).getTime() + 86_400_000)).toISOString().slice(0, 10);
      return { task_id: task.id, start_date: startDate, due_date: due, reason: scheduleReason(lang) };
    });
    suggestions = validateSuggestions(raw, tasks.results, edges.results, project.start_date, project.target_date);
    console.error(JSON.stringify({ message: "排程建議降級", project_id: projectId, error: error instanceof Error ? error.message : String(error) }));
  }
  return c.json({ suggestions, fallback });
});

// 側邊欄的問答。唯讀：只把使用者「看得到」的專案摘要餵進去，範圍與 /projects 完全同一條判斷。
aiRoutes.post("/assistant", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const question = requiredString(body, "question");
  if (!question) return c.json({ error: "請輸入問題" }, 422);
  const lang = normalizeAiLang(body.lang);
  const user = c.get("user");
  // 只把自己公司的專案餵給 AI：不依賴 projectRows 是否已依公司過濾。
  const ownGroups = await companyGroupIds(c.env.DB, user.company_id);
  const visible = (await projectRows(c.env.DB, user.company_id)).filter((row) => canViewProject(user, accessFrom(row))).filter((row) => ownGroups.has(row.group_id));
  const projects: AssistantProjectSummary[] = visible.slice(0, MAX_CONTEXT_PROJECTS).map((row) => ({
    name: row.name, group: row.group_name, product: row.product ?? "", site: row.site ?? "",
    status: row.status, progress: row.progress, target_date: row.target_date, last_activity: row.last_activity_at,
  }));

  // 開著某個專案時附上它的細節。專案 id 由前端帶，但一定要重新確認可見性——
  // 不能因為前端說得出 id 就相信它看得到。
  const projectId = optionalString(body, "project_id");
  const current = projectId ? visible.find((row) => row.id === projectId) : undefined;
  let detail: Record<string, unknown> | null = null;
  if (current) {
    const [tasks, milestones, updates] = await Promise.all([
      c.env.DB.prepare("SELECT t.title,t.due_date,t.done,s.name AS stage FROM tasks t JOIN stages s ON s.id=t.stage_id WHERE t.project_id=? ORDER BY s.position,t.position LIMIT 120").bind(current.id).all<Record<string, unknown>>(),
      c.env.DB.prepare("SELECT title,due_date,end_date,done,kind FROM milestones WHERE project_id=? ORDER BY due_date LIMIT 60").bind(current.id).all<Record<string, unknown>>(),
      c.env.DB.prepare("SELECT content,created_at FROM progress_updates WHERE project_id=? ORDER BY created_at DESC LIMIT 5").bind(current.id).all<Record<string, unknown>>(),
    ]);
    detail = { name: current.name, description: current.description, goal: current.goal_summary, progress: current.progress, tasks: tasks.results, milestones: milestones.results, recent_updates: updates.results };
  }

  const history = (Array.isArray(body.history) ? body.history : []).slice(-MAX_HISTORY_TURNS)
    .filter((item): item is { role: string; content: string } => !!item && typeof item === "object" && typeof (item as { content?: unknown }).content === "string")
    .map((item) => ({ role: item.role === "assistant" ? "assistant" as const : "user" as const, content: item.content.slice(0, 4_000) }));

  try {
    const reply = await llmChat(c.env, [
      { role: "system", content: buildAssistantPrompt(lang) },
      ...history,
      { role: "user", content: JSON.stringify({ today: taipeiDate(), asking_user: { name: user.name, group: user.group_name }, projects, open_project: detail, question }) },
    ], { timeoutMs: 90_000 });
    return c.json({ reply, project_count: projects.length });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "AI 小幫手失敗", error: reason }));
    // 管理員看得到真正的原因。只回「暫時無法回應」的話，回報者與修的人都在猜。
    return c.json({ error: adminDetail(user, "AI 小幫手暫時無法回應，請稍後再試", reason) }, 503);
  }
});

/**
 * AI 小幫手的操作模式：AI 可以用和 AI 連接器相同的工具查資料；會改資料的動作回成確認卡，
 * 由 /agent/execute 在使用者按「確認」後才執行。LLM 不支援工具時回 fallback，前端改用 /assistant 純問答。
 */
/** Hono 的 executionCtx 在沒有執行環境時（測試）會丟錯；工具只用它延後背景工作，沒有就算了。 */
const executionOf = (c: { executionCtx: unknown }): ExecutionContext | undefined => { try { return c.executionCtx as ExecutionContext; } catch { return undefined; } };

aiRoutes.post("/agent", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const question = requiredString(body, "question");
  if (!question) return c.json({ error: "請輸入問題" }, 422);
  const lang = normalizeAiLang(body.lang);
  const user = c.get("user");
  const ctx = assistantContext(c.env, executionOf(c), user);
  const projectId = optionalString(body, "project_id");
  // 前端帶來的專案 id 一樣要重新確認看得到，看不到就當作沒開專案。
  const openProject = projectId ? await resolveProject(ctx, projectId).then((project) => ({ id: project.id, name: project.name })).catch(() => null) : null;
  const history = (Array.isArray(body.history) ? body.history : []).slice(-MAX_HISTORY_TURNS)
    .filter((item): item is { role: string; content: string } => !!item && typeof item === "object" && typeof (item as { content?: unknown }).content === "string")
    .map((item) => ({ role: item.role === "assistant" ? "assistant" as const : "user" as const, content: item.content.slice(0, 4_000) }));
  try {
    return c.json(await runAssistantTurn(c.env, ctx, { question, history, lang, openProject }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof ToolCallingUnavailable) {
      console.warn(JSON.stringify({ message: "AI 小幫手無法使用工具，改用純問答", error: reason }));
      return c.json({ fallback: true });
    }
    console.error(JSON.stringify({ message: "AI 小幫手操作失敗", error: reason }));
    return c.json({ error: adminDetail(user, "AI 小幫手暫時無法回應，請稍後再試", reason) }, 503);
  }
});

aiRoutes.post("/agent/execute", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const ctx = assistantContext(c.env, executionOf(c), c.get("user"));
  try {
    return c.json({ ok: true, result: await executeAssistantAction(ctx, body.tool, body.args) });
  } catch (error) {
    if (error instanceof ToolError) return c.json({ error: error.message }, 422);
    throw error;
  }
});

/**
 * 整理專案：使用者把專案目前的情況整段寫進來，AI 對照現有資料提出一整份變更清單（設定、背景、任務、里程碑、進度紀錄）。
 * 一個字都不寫：清單回到畫面，使用者勾選後逐項經 /agent/execute 以本人身分執行。
 * 語言模型不支援工具呼叫時，退回原本的「任務與里程碑草稿」，同樣包成確認卡。
 */
aiRoutes.post("/organize", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const projectId = requiredString(body, "project_id");
  const brief = requiredString(body, "brief");
  if (!projectId || !brief) return c.json({ error: "請提供專案與說明" }, 422);
  const lang = normalizeAiLang(body.lang);
  const user = c.get("user");
  const ctx = assistantContext(c.env, executionOf(c), user);
  let current: Awaited<ReturnType<typeof loadProjectForAgent>>;
  try { current = await loadProjectForAgent(ctx, projectId); } catch (error) {
    if (error instanceof ToolError) return c.json({ error: "找不到專案" }, 404);
    throw error;
  }
  // 讀得到還不夠——清單的用途就是要寫進去，沒有編輯權就不必產。
  if (!current.permissions.can_edit) return c.json({ error: "沒有編輯權限" }, 403);
  const project = { id: current.id, name: current.name };
  try {
    return c.json(await runOrganizeTurn(c.env, ctx, { project, current, brief, lang }));
  } catch (error) {
    if (!(error instanceof ToolCallingUnavailable)) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ message: "AI 整理專案失敗", project_id: projectId, error: reason }));
      return c.json({ error: adminDetail(user, "AI 暫時無法整理，請稍後再試", reason) }, 503);
    }
  }
  try {
    return c.json(await planAsActions(c.env, ctx, project, brief, lang));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "AI 專案草稿失敗", project_id: projectId, error: reason }));
    return c.json({ error: adminDetail(user, "AI 暫時無法產生草稿，請稍後再試", reason) }, 503);
  }
});

/** 不用工具呼叫的退路：請 AI 只拆出任務與里程碑，再包成和工具相同的確認卡。 */
async function planAsActions(env: Env, ctx: ToolContext, project: { id: string; name: string }, brief: string, lang: AiLang) {
  const [row, stageRows, taskRows, milestoneRows] = await Promise.all([
    env.DB.prepare("SELECT description,goal_summary FROM projects WHERE id=?").bind(project.id).first<{ description: string; goal_summary: string }>(),
    env.DB.prepare("SELECT name FROM stages WHERE project_id=? ORDER BY position").bind(project.id).all<{ name: string }>(),
    env.DB.prepare("SELECT title FROM tasks WHERE project_id=? ORDER BY created_at LIMIT 120").bind(project.id).all<{ title: string }>(),
    env.DB.prepare("SELECT title,due_date FROM milestones WHERE project_id=? ORDER BY due_date LIMIT 60").bind(project.id).all<Record<string, unknown>>(),
  ]);
  const stages = stageRows.results.map((stage) => stage.name);
  const text = await llmChat(env, [
    { role: "system", content: buildPlanPrompt(lang, stages, taipeiDate()) },
    { role: "user", content: JSON.stringify({ project: { name: project.name, description: row?.description ?? "", goal: row?.goal_summary ?? "" }, brief: brief.slice(0, MAX_BRIEF), existing_tasks: taskRows.results.map((task) => task.title), existing_milestones: milestoneRows.results }) },
  ], { json: true, timeoutMs: 90_000 });
  const plan = sanitizePlan(parseLooseJson<Record<string, unknown>>(text), stages);
  const proposals = [
    ...plan.tasks.map((task, index) => proposeAction(ctx, `plan_task_${index}`, "create_task", { project: project.id, title: task.title, ...(task.stage ? { stage: task.stage } : {}), ...(task.due_date ? { due_date: task.due_date } : {}) }, lang)),
    // 里程碑一定要有日期；草稿裡沒有日期的寧可不列，也不替使用者猜。
    ...plan.milestones.filter((milestone) => milestone.due_date).map((milestone, index) => proposeAction(ctx, `plan_ms_${index}`, "add_milestone", { project: project.id, title: milestone.title, date: milestone.due_date, ...(milestone.end_date ? { end_date: milestone.end_date } : {}) }, lang)),
  ];
  const actions = (await Promise.all(proposals)).filter((action): action is NonNullable<typeof action> => !!action);
  return { reply: lang === "zh" ? "目前的 AI 服務只能整理出任務與里程碑，專案設定、背景與進度紀錄請在專案頁修改。" : "The current AI service can only draft tasks and milestones; change settings, background and progress updates on the project page.", actions, lookups: [] };
}

/** 一般使用者只看得到「暫時無法回應」；管理員多看到供應商回的原因，否則沒人查得出來。 */
function adminDetail(user: { role: string }, message: string, reason: string): string {
  return user.role === "admin" ? `${message}（${reason}）` : message;
}

// 管理員專用的連線診斷。在瀏覽器直接開 /api/ai/diagnostics 就能看結果——
// AI 失敗時最花時間的一直是「到底是金鑰、模型名還是逾時」，這裡一次講清楚。
aiRoutes.get("/diagnostics", async (c) => {
  const user = c.get("user");
  // 診斷頁會顯示整個平台的 AI 設定並發出付費的測試呼叫，只給系統管理員，不給各公司的管理員。
  if (user.is_system_admin !== 1) return c.json({ error: "僅系統管理員可使用" }, 403);
  const main = llmEndpoint(c.env);
  const advisor = llmEndpoint(c.env, "advisor");
  const result: Record<string, unknown> = {
    main_provider_setting: c.env.LLM_MAIN_PROVIDER ?? "ollama",
    key_present: !!c.env.LLM_API_KEY,
    ollama_key_present: !!c.env.OLLAMA_API_KEY,
    // 沒有任何金鑰時 llmChat 會靜靜地改用 Workers AI，答案品質不同但不會報錯。
    provider: main?.provider ?? "Cloudflare Workers AI（沒有設定 OLLAMA_API_KEY 或 LLM_API_KEY）",
    base_url: main?.baseUrl ?? null,
    model: main?.model ?? null,
    advisor_model: advisor?.model ?? null,
  };
  const probe = async (role: LlmRole) => {
    const started = Date.now();
    try {
      const reply = await llmChat(c.env, [{ role: "user", content: "Reply with the single word: ok" }], { attempts: 1, timeoutMs: 20_000, role });
      return { ok: true, reply: reply.slice(0, 120), elapsed_ms: Date.now() - started };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), elapsed_ms: Date.now() - started };
    }
  };
  // 網路搜尋用 LLM_API_KEY（DeepSeek），和 Ollama 無關；搜一筆確認金鑰與餘額。
  const probeWeb = async () => {
    if (!webSearchEndpoint(c.env)) return { ok: false, error: "沒有設定 DeepSeek 的 LLM_API_KEY（或 LLM_BASE_URL 不是 api.deepseek.com）" };
    const started = Date.now();
    try {
      const results = await webSearch(c.env, { query: "TFDA 公告", count: 1 });
      return { ok: true, results: results.length, elapsed_ms: Date.now() - started };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), elapsed_ms: Date.now() - started };
    }
  };
  const [mainResult, advisorResult, webResult] = await Promise.all([probe("main"), advisor ? probe("advisor") : Promise.resolve(null), probeWeb()]);
  Object.assign(result, mainResult);
  if (advisorResult) result.advisor = advisorResult;
  result.web_search = webResult;
  return c.json(result);
});
