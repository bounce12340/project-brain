import { Hono } from "hono";
import type { AppContext, AuthUser } from "../types";
import { createId, getProjectAccess, writeAudit } from "../services/db";
import { canEditProgress, canManageProject, canViewProject } from "../services/permissions";
import {
  AGENT_CALLBACK_TTL_DAYS, AGENT_CONTENT_MAX, AGENT_INSTRUCTION_MAX, AGENT_MAX_EVENTS_PER_RUN, AGENT_REPORT_KINDS, AGENT_REPORT_STATUSES,
  AgentConfigError, AgentQuotaError, addRunEvent, canManageAgentConnection, connectionUsableFor, constantTimeEqual,
  createAgentRun, dispatchAgentRun, encryptSecret, newSigningSecret, nextScheduleRun, validateEndpoint, validateHeaderName, validateScheduleTiming,
  type AgentConnectionRow, type AgentReportKind,
} from "../services/agent-platform";
import { sha256 } from "../services/crypto";

/** /api 底下：管理 agent 連結、在任務上派工、看派工紀錄。 */
export const agentRoutes = new Hono<AppContext>();
/** /agent-callback 底下（不在 /api，不用登入）：agent 用派工專用的憑證回報。 */
export const agentCallbackRoutes = new Hono<AppContext>();

const executionOf = (c: { executionCtx: unknown }): ExecutionContext | undefined => { try { return c.executionCtx as ExecutionContext; } catch { return undefined; } };
const configError = (error: unknown) => error instanceof AgentConfigError ? error.message : null;

async function projectAccessFor(db: D1Database, projectId: string | null, user: AuthUser) {
  return projectId ? getProjectAccess(db, projectId, user) : null;
}

/** 回給畫面的連結資料：金鑰一律不回；網址可能本身就是機密（很多 webhook 網址即憑證），只給管理者看完整網址。 */
function publicConnection(row: AgentConnectionRow & { project_name?: string | null; created_by_name?: string | null }, canManage: boolean, viewerId: string) {
  return {
    id: row.id, name: row.name, kind: row.kind, delivery: row.delivery, project_id: row.project_id, project_name: row.project_name ?? null, enabled: row.enabled === 1,
    endpoint: row.delivery === "mailbox" ? null : canManage ? row.endpoint_url : new URL(row.endpoint_url).hostname,
    auth_header_name: canManage ? row.auth_header_name : null, has_auth_header: Boolean(row.auth_header_ciphertext),
    personal: row.personal === 1, is_mine: row.created_by === viewerId, can_dispatch: row.enabled === 1 && (row.personal !== 1 || row.created_by === viewerId),
    created_by_name: row.created_by_name ?? null, created_at: row.created_at, updated_at: row.updated_at, can_manage: canManage,
  };
}

async function loadConnection(db: D1Database, id: string, companyId: string) {
  return db.prepare("SELECT * FROM agent_connections WHERE id=? AND company_id=?").bind(id, companyId).first<AgentConnectionRow>();
}

agentRoutes.get("/agents", async (c) => {
  const user = c.get("user");
  const rows = (await c.env.DB.prepare(`SELECT ac.*,p.name AS project_name,u.name AS created_by_name FROM agent_connections ac
    LEFT JOIN projects p ON p.id=ac.project_id LEFT JOIN users u ON u.id=ac.created_by WHERE ac.company_id=? ORDER BY ac.project_id IS NOT NULL, ac.name`).bind(user.company_id).all<AgentConnectionRow & { project_name: string | null; created_by_name: string | null }>()).results;
  const connections = [];
  for (const row of rows) {
    const access = await projectAccessFor(c.env.DB, row.project_id, user);
    // 專案專用的連結只有看得到那個專案的人才看得到。
    if (row.project_id && (!access || !canViewProject(user, access))) continue;
    const canManage = canManageAgentConnection(user, row, access);
    // 個人專用的 agent 只有建立者看得到（管理者仍看得到，才能停用或刪除）。
    if (row.personal === 1 && row.created_by !== user.id && !canManage) continue;
    connections.push(publicConnection(row, canManage, user.id));
  }
  const manageable = user.role === "admin"
    ? (await c.env.DB.prepare("SELECT p.id,p.name FROM projects p JOIN groups g ON g.id=p.group_id WHERE g.company_id=? AND p.status!='archived' ORDER BY p.name").bind(user.company_id).all<{ id: string; name: string }>()).results
    : (await c.env.DB.prepare("SELECT p.id,p.name FROM projects p JOIN groups g ON g.id=p.group_id WHERE g.company_id=? AND p.owner_id=? AND p.status!='archived' ORDER BY p.name").bind(user.company_id, user.id).all<{ id: string; name: string }>()).results;
  return c.json({ connections, can_create_company_wide: user.role === "admin", manageable_projects: manageable, configured: Boolean((c.env as unknown as { AGENT_SECRET_KEY?: string }).AGENT_SECRET_KEY) });
});

agentRoutes.post("/agents", async (c) => {
  const user = c.get("user");
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || [...name].length > 80) return c.json({ error: "請填寫 agent 名稱（80 字以內）" }, 422);
  const projectId = typeof body.project_id === "string" && body.project_id.trim() ? body.project_id.trim() : null;
  const personal = body.personal === true ? 1 : 0;
  const access = await projectAccessFor(c.env.DB, projectId, user);
  if (projectId && (!access || !canViewProject(user, access))) return c.json({ error: "找不到專案" }, 404);
  if (!canManageAgentConnection(user, { company_id: user.company_id, project_id: projectId }, access)) {
    return c.json({ error: projectId ? "只有專案負責人或管理員可以替這個專案設定 agent" : "只有管理員可以建立全公司共用的 agent" }, 403);
  }
  if (body.delivery === "mailbox") {
    // 取件模式：沒有網址、驗證標頭與簽章金鑰（agent 經連接器以自己的帳號取件回報），不需要加密主金鑰。
    const id = createId("agent");
    await c.env.DB.prepare(`INSERT INTO agent_connections (id,company_id,project_id,name,kind,delivery,endpoint_url,signing_secret_ciphertext,personal,created_by)
      VALUES (?,?,?,?, 'webhook','mailbox','','',?,?)`).bind(id, user.company_id, projectId, name, personal, user.id).run();
    await writeAudit(c.env.DB, user, "agent_connection_create", "agent_connection", id, `新增 agent「${name}」（${projectId ? "專案專用" : "全公司共用"}${personal ? "，個人專用" : ""}，取件模式）`);
    return c.json({ id }, 201);
  }
  if (body.delivery !== undefined && body.delivery !== "webhook") return c.json({ error: "delivery 必須是 webhook 或 mailbox" }, 422);
  try {
    const endpoint = validateEndpoint(body.endpoint, c.env.APP_BASE_URL);
    const headerName = validateHeaderName(body.auth_header_name);
    const headerValue = typeof body.auth_header_value === "string" ? body.auth_header_value : "";
    if (headerName && !headerValue) return c.json({ error: "請填寫驗證標頭的值" }, 422);
    if (headerValue.length > 4000) return c.json({ error: "驗證標頭的值太長" }, 422);
    const signingSecret = newSigningSecret();
    const id = createId("agent");
    await c.env.DB.prepare(`INSERT INTO agent_connections (id,company_id,project_id,name,kind,endpoint_url,auth_header_name,auth_header_ciphertext,signing_secret_ciphertext,personal,created_by)
      VALUES (?,?,?,?, 'webhook',?,?,?,?,?,?)`).bind(id, user.company_id, projectId, name, endpoint, headerName, headerName ? await encryptSecret(c.env, headerValue) : null, await encryptSecret(c.env, signingSecret), personal, user.id).run();
    await writeAudit(c.env.DB, user, "agent_connection_create", "agent_connection", id, `新增 agent「${name}」（${projectId ? "專案專用" : "全公司共用"}${personal ? "，個人專用" : ""}，${new URL(endpoint).hostname}）`);
    // 簽章金鑰只在建立時顯示這一次，之後只能重設。
    return c.json({ id, signing_secret: signingSecret }, 201);
  } catch (error) {
    const message = configError(error);
    if (message) return c.json({ error: message }, 422);
    throw error;
  }
});

agentRoutes.patch("/agents/:id", async (c) => {
  const user = c.get("user");
  const current = await loadConnection(c.env.DB, c.req.param("id"), user.company_id);
  if (!current) return c.json({ error: "找不到 agent" }, 404);
  const access = await projectAccessFor(c.env.DB, current.project_id, user);
  if (current.project_id && (!access || !canViewProject(user, access))) return c.json({ error: "找不到 agent" }, 404);
  if (!canManageAgentConnection(user, current, access)) return c.json({ error: "沒有管理這個 agent 的權限" }, 403);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  // 個人專用只能由建立者本人切換（不能把別人的 agent 變成只有那個人能用、也不能替別人解除）。
  if ("personal" in body && (body.personal ? 1 : 0) !== current.personal && current.created_by !== user.id) return c.json({ error: "只有建立這個 agent 的人可以切換個人專用" }, 403);
  const personal = "personal" in body ? (body.personal ? 1 : 0) : current.personal;
  if (current.delivery === "mailbox" && ["endpoint", "auth_header_name", "auth_header_value", "rotate_signing_secret", "delivery"].some((key) => key in body && body[key] !== null && body[key] !== "" && body[key] !== false)) {
    return c.json({ error: "取件模式的 agent 沒有網址、驗證標頭或簽章金鑰，只能改名稱或啟用狀態" }, 422);
  }
  if (current.delivery === "mailbox") {
    const name = "name" in body ? (typeof body.name === "string" ? body.name.trim() : "") : current.name;
    if (!name || [...name].length > 80) return c.json({ error: "請填寫 agent 名稱（80 字以內）" }, 422);
    const enabled = "enabled" in body ? (body.enabled ? 1 : 0) : current.enabled;
    await c.env.DB.prepare("UPDATE agent_connections SET name=?,enabled=?,personal=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(name, enabled, personal, current.id).run();
    await writeAudit(c.env.DB, user, "agent_connection_update", "agent_connection", current.id, `修改 agent「${name}」（${Object.keys(body).join("、")}）`);
    return c.json({ ok: true });
  }
  if ("delivery" in body && body.delivery !== "webhook") return c.json({ error: "建立後不能更改派送方式" }, 422);
  try {
    const name = "name" in body ? (typeof body.name === "string" ? body.name.trim() : "") : current.name;
    if (!name || [...name].length > 80) return c.json({ error: "請填寫 agent 名稱（80 字以內）" }, 422);
    const endpoint = "endpoint" in body ? validateEndpoint(body.endpoint, c.env.APP_BASE_URL) : current.endpoint_url;
    let headerName = current.auth_header_name;
    let headerCipher = current.auth_header_ciphertext;
    if ("auth_header_name" in body) {
      headerName = validateHeaderName(body.auth_header_name);
      if (!headerName) headerCipher = null;
    }
    if (typeof body.auth_header_value === "string" && body.auth_header_value) {
      if (!headerName) return c.json({ error: "請先填寫驗證標頭名稱" }, 422);
      if (body.auth_header_value.length > 4000) return c.json({ error: "驗證標頭的值太長" }, 422);
      headerCipher = await encryptSecret(c.env, body.auth_header_value);
    }
    if (headerName && !headerCipher) return c.json({ error: "請填寫驗證標頭的值" }, 422);
    const enabled = "enabled" in body ? (body.enabled ? 1 : 0) : current.enabled;
    let signingSecret: string | undefined;
    let signingCipher = current.signing_secret_ciphertext;
    if (body.rotate_signing_secret === true) { signingSecret = newSigningSecret(); signingCipher = await encryptSecret(c.env, signingSecret); }
    await c.env.DB.prepare("UPDATE agent_connections SET name=?,endpoint_url=?,auth_header_name=?,auth_header_ciphertext=?,signing_secret_ciphertext=?,enabled=?,personal=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(name, endpoint, headerName, headerCipher, signingCipher, enabled, personal, current.id).run();
    const changed = Object.keys(body).filter((key) => key !== "auth_header_value" || body.auth_header_value).map((key) => key === "auth_header_value" ? "驗證標頭的值" : key);
    await writeAudit(c.env.DB, user, "agent_connection_update", "agent_connection", current.id, `修改 agent「${name}」（${changed.join("、")}）`);
    return c.json({ ok: true, ...(signingSecret ? { signing_secret: signingSecret } : {}) });
  } catch (error) {
    const message = configError(error);
    if (message) return c.json({ error: message }, 422);
    throw error;
  }
});

agentRoutes.delete("/agents/:id", async (c) => {
  const user = c.get("user");
  const current = await loadConnection(c.env.DB, c.req.param("id"), user.company_id);
  if (!current) return c.json({ error: "找不到 agent" }, 404);
  const access = await projectAccessFor(c.env.DB, current.project_id, user);
  if (current.project_id && (!access || !canViewProject(user, access))) return c.json({ error: "找不到 agent" }, 404);
  if (!canManageAgentConnection(user, current, access)) return c.json({ error: "沒有管理這個 agent 的權限" }, 403);
  // 派工紀錄保留（connection_id 變成 NULL，名稱另存一份），刪連結不刪歷史。
  await c.env.DB.prepare("DELETE FROM agent_connections WHERE id=?").bind(current.id).run();
  await writeAudit(c.env.DB, user, "agent_connection_delete", "agent_connection", current.id, `刪除 agent「${current.name}」`);
  return c.json({ ok: true });
});

async function taskWithProject(db: D1Database, taskId: string) {
  return db.prepare("SELECT t.id,t.title,t.description,t.due_date,t.project_id,s.name AS stage_name,p.name AS project_name FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN stages s ON s.id=t.stage_id WHERE t.id=?")
    .bind(taskId).first<{ id: string; title: string; description: string; due_date: string | null; project_id: string; stage_name: string | null; project_name: string }>();
}

agentRoutes.get("/tasks/:id/agent-runs", async (c) => {
  const user = c.get("user");
  const task = await taskWithProject(c.env.DB, c.req.param("id"));
  const access = task ? await getProjectAccess(c.env.DB, task.project_id, user) : null;
  if (!task || !access || !canViewProject(user, access)) return c.json({ error: "找不到任務" }, 404);
  const runs = (await c.env.DB.prepare(`SELECT r.id,r.connection_id,r.connection_name,ac.delivery,r.trigger,r.instruction,r.status,r.attempts,r.last_error,r.created_at,r.updated_at,r.completed_at,r.created_by,u.name AS created_by_name
    FROM agent_runs r LEFT JOIN users u ON u.id=r.created_by LEFT JOIN agent_connections ac ON ac.id=r.connection_id WHERE r.task_id=? AND r.company_id=? ORDER BY r.created_at DESC LIMIT 50`).bind(task.id, user.company_id).all<Record<string, unknown> & { id: string; created_by: string }>()).results;
  const events = runs.length ? (await c.env.DB.prepare(`SELECT run_id,source,kind,content,created_at FROM agent_run_events WHERE run_id IN (${runs.map(() => "?").join(",")}) ORDER BY created_at, rowid`).bind(...runs.map((run) => run.id)).all<{ run_id: string }>()).results : [];
  const usable = (await c.env.DB.prepare("SELECT id,name,project_id FROM agent_connections WHERE company_id=? AND enabled=1 AND (project_id IS NULL OR project_id=?) AND (personal=0 OR created_by=?) ORDER BY project_id IS NULL, name").bind(user.company_id, task.project_id, user.id).all<{ id: string; name: string; project_id: string | null }>()).results;
  const canDispatch = canEditProgress(user, access);
  const schedules = (await c.env.DB.prepare(`SELECT s.id,s.instruction,s.frequency,s.weekday,s.month_day,s.time_of_day,s.enabled,s.next_run_at,s.last_run_at,s.created_by,a.name AS agent_name,u.name AS created_by_name
    FROM agent_schedules s LEFT JOIN agent_connections a ON a.id=s.connection_id LEFT JOIN users u ON u.id=s.created_by WHERE s.task_id=? AND s.company_id=? ORDER BY s.created_at`).bind(task.id, user.company_id).all<Record<string, unknown> & { created_by: string }>()).results;
  return c.json({
    schedules: schedules.map(({ created_by, ...row }) => ({ ...row, can_manage: created_by === user.id || canManageProject(user, access) })),
    runs: runs.map((run) => ({ ...run, events: events.filter((event) => event.run_id === run.id), can_cancel: ["queued", "sent", "in_progress", "waiting"].includes(String(run.status)) && (run.created_by === user.id || canManageProject(user, access)) })),
    agents: canDispatch ? usable : [],
    can_dispatch: canDispatch,
  });
});

agentRoutes.post("/tasks/:id/agent-runs", async (c) => {
  const user = c.get("user");
  const task = await taskWithProject(c.env.DB, c.req.param("id"));
  const access = task ? await getProjectAccess(c.env.DB, task.project_id, user) : null;
  if (!task || !access || !canViewProject(user, access)) return c.json({ error: "找不到任務" }, 404);
  if (!canEditProgress(user, access)) return c.json({ error: "沒有編輯這個專案的權限" }, 403);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
  if (!instruction) return c.json({ error: "請寫下要 agent 做什麼" }, 422);
  if ([...instruction].length > AGENT_INSTRUCTION_MAX) return c.json({ error: `指示不可超過 ${AGENT_INSTRUCTION_MAX.toLocaleString("en-US")} 字` }, 422);
  const connection = typeof body.agent_id === "string" ? await loadConnection(c.env.DB, body.agent_id, user.company_id) : null;
  if (!connection || !connectionUsableFor(connection, task.project_id, user.company_id, user.id)) return c.json({ error: "找不到可用的 agent" }, 404);
  // AI 小幫手／AI 連接器代為派工時標記來源（時間軸上看得出是誰經由 AI 派的）。
  const trigger = body.via === "assistant" ? "assistant" : "manual";
  let runId: string;
  try {
    runId = await createAgentRun(c.env, { companyId: user.company_id, connection, projectId: task.project_id, taskId: task.id, trigger, instruction, createdBy: user.id });
  } catch (error) {
    if (error instanceof AgentQuotaError) return c.json({ error: error.message }, 429);
    throw error;
  }
  await writeAudit(c.env.DB, user, "agent_run_create", "agent_run", runId, `派工給 agent「${connection.name}」：任務「${task.title}」`);
  // 對方可能要好幾秒（重試時更久）：線上在背景送，畫面先回應；測試環境沒有 executionCtx 就直接等。
  const delivery = dispatchAgentRun(c.env, runId);
  const execution = executionOf(c);
  if (execution) execution.waitUntil(delivery); else await delivery;
  return c.json({ id: runId, status: "queued" }, 202);
});

agentRoutes.post("/agent-runs/:id/cancel", async (c) => {
  const user = c.get("user");
  const run = await c.env.DB.prepare("SELECT id,project_id,created_by,status,connection_name FROM agent_runs WHERE id=? AND company_id=?").bind(c.req.param("id"), user.company_id).first<{ id: string; project_id: string; created_by: string; status: string; connection_name: string }>();
  const access = run ? await getProjectAccess(c.env.DB, run.project_id, user) : null;
  if (!run || !access || !canViewProject(user, access)) return c.json({ error: "找不到派工紀錄" }, 404);
  if (run.created_by !== user.id && !canManageProject(user, access)) return c.json({ error: "只有派工的人、專案負責人或管理員可以取消" }, 403);
  if (!["queued", "sent", "in_progress", "waiting"].includes(run.status)) return c.json({ error: "這次派工已經結束" }, 422);
  await c.env.DB.prepare("UPDATE agent_runs SET status='cancelled',updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=?").bind(run.id).run();
  await addRunEvent(c.env.DB, run.id, "user", "status", `${user.name} 取消了這次派工；agent 之後的回報會被拒絕`);
  await writeAudit(c.env.DB, user, "agent_run_cancel", "agent_run", run.id, `取消派工（${run.connection_name}）`);
  return c.json({ ok: true });
});

// ---------- 排程派工 ----------

const MAX_SCHEDULES_PER_TASK = 10;
const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];
const describeTiming = (row: { frequency: string; weekday: number | null; month_day: number | null; time_of_day: string }) =>
  row.frequency === "daily" ? `每天 ${row.time_of_day}` : row.frequency === "weekly" ? `每週${WEEKDAY[row.weekday ?? 0]} ${row.time_of_day}` : `每月 ${row.month_day} 日 ${row.time_of_day}`;

agentRoutes.post("/tasks/:id/agent-schedules", async (c) => {
  const user = c.get("user");
  const task = await taskWithProject(c.env.DB, c.req.param("id"));
  const access = task ? await getProjectAccess(c.env.DB, task.project_id, user) : null;
  if (!task || !access || !canViewProject(user, access)) return c.json({ error: "找不到任務" }, 404);
  if (!canEditProgress(user, access)) return c.json({ error: "沒有編輯這個專案的權限" }, 403);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
  if (!instruction) return c.json({ error: "請寫下要 agent 做什麼" }, 422);
  if ([...instruction].length > AGENT_INSTRUCTION_MAX) return c.json({ error: `指示不可超過 ${AGENT_INSTRUCTION_MAX.toLocaleString("en-US")} 字` }, 422);
  const connection = typeof body.agent_id === "string" ? await loadConnection(c.env.DB, body.agent_id, user.company_id) : null;
  if (!connection || !connectionUsableFor(connection, task.project_id, user.company_id, user.id)) return c.json({ error: "找不到可用的 agent" }, 404);
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM agent_schedules WHERE task_id=?").bind(task.id).first<number>("n");
  if ((count ?? 0) >= MAX_SCHEDULES_PER_TASK) return c.json({ error: `每個任務最多 ${MAX_SCHEDULES_PER_TASK} 個排程` }, 422);
  try {
    const timing = validateScheduleTiming(body);
    const id = createId("asch");
    await c.env.DB.prepare("INSERT INTO agent_schedules (id,company_id,project_id,task_id,connection_id,instruction,frequency,weekday,month_day,time_of_day,next_run_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, user.company_id, task.project_id, task.id, connection.id, instruction, timing.frequency, timing.weekday, timing.month_day, timing.time_of_day, nextScheduleRun(timing), user.id).run();
    await writeAudit(c.env.DB, user, "agent_schedule_create", "agent_schedule", id, `排程派工給 agent「${connection.name}」（${describeTiming(timing)}）：任務「${task.title}」`);
    return c.json({ id }, 201);
  } catch (error) {
    const message = configError(error);
    if (message) return c.json({ error: message }, 422);
    throw error;
  }
});

async function scheduleForManage(c: { env: Env }, id: string, user: AuthUser) {
  const row = await c.env.DB.prepare("SELECT s.*,a.name AS agent_name FROM agent_schedules s LEFT JOIN agent_connections a ON a.id=s.connection_id WHERE s.id=? AND s.company_id=?").bind(id, user.company_id)
    .first<{ id: string; project_id: string; created_by: string; enabled: number; frequency: "daily" | "weekly" | "monthly"; weekday: number | null; month_day: number | null; time_of_day: string; agent_name: string | null }>();
  const access = row ? await getProjectAccess(c.env.DB, row.project_id, user) : null;
  if (!row || !access || !canViewProject(user, access)) return { error: "找不到排程", status: 404 as const };
  if (row.created_by !== user.id && !canManageProject(user, access)) return { error: "只有建立排程的人、專案負責人或管理員可以修改", status: 403 as const };
  return { row };
}

agentRoutes.patch("/agent-schedules/:id", async (c) => {
  const user = c.get("user");
  const found = await scheduleForManage(c, c.req.param("id"), user);
  if ("error" in found) return c.json({ error: found.error }, found.status);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const enabled = body.enabled ? 1 : 0;
  // 重新啟用時從現在算下一次，避免補跑停用期間的每一次。
  await c.env.DB.prepare("UPDATE agent_schedules SET enabled=?,next_run_at=? WHERE id=?").bind(enabled, nextScheduleRun(found.row), found.row.id).run();
  await writeAudit(c.env.DB, user, "agent_schedule_update", "agent_schedule", found.row.id, `${enabled ? "啟用" : "停用"}排程派工（${found.row.agent_name ?? ""}，${describeTiming(found.row)}）`);
  return c.json({ ok: true });
});

agentRoutes.delete("/agent-schedules/:id", async (c) => {
  const user = c.get("user");
  const found = await scheduleForManage(c, c.req.param("id"), user);
  if ("error" in found) return c.json({ error: found.error }, found.status);
  await c.env.DB.prepare("DELETE FROM agent_schedules WHERE id=?").bind(found.row.id).run();
  await writeAudit(c.env.DB, user, "agent_schedule_delete", "agent_schedule", found.row.id, `刪除排程派工（${found.row.agent_name ?? ""}，${describeTiming(found.row)}）`);
  return c.json({ ok: true });
});

// ---------- agent 回報 ----------

const REPORT_LABEL: Record<AgentReportKind, string> = { progress: "進度", handoff: "交接", question: "問題", result: "結果" };

type ReportableRun = { id: string; project_id: string; task_id: string | null; task_title: string | null; status: string; created_by: string; connection_name: string; created_at: string };
const REPORTABLE_RUN_SQL = "SELECT r.id,r.project_id,r.task_id,r.status,r.created_by,r.connection_name,r.created_at,r.callback_token_hash,r.company_id,r.connection_id,t.title AS task_title FROM agent_runs r LEFT JOIN tasks t ON t.id=r.task_id WHERE r.id=?";

/** agent 回報（webhook 的 callback 與取件模式的連接器共用）：檢查期限、狀態、內容後寫進時間軸，必要時通知派工者。 */
async function applyAgentReport(db: D1Database, run: ReportableRun, body: Record<string, unknown>): Promise<{ code: 200 | 409 | 410 | 422 | 429; json: Record<string, unknown> }> {
  const created = Date.parse(run.created_at.includes("T") ? run.created_at : `${run.created_at.replace(" ", "T")}Z`);
  if (Date.now() - created > AGENT_CALLBACK_TTL_DAYS * 86_400_000) return { code: 410, json: { error: "回報期限（30 天）已過" } };
  if (run.status === "cancelled") return { code: 409, json: { error: "這次派工已被取消" } };
  const kind = body.kind as AgentReportKind;
  if (!AGENT_REPORT_KINDS.includes(kind)) return { code: 422, json: { error: "kind 必須是 progress、handoff、question 或 result" } };
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!content) return { code: 422, json: { error: "content 不可空白" } };
  if ([...content].length > AGENT_CONTENT_MAX) return { code: 422, json: { error: `content 不可超過 ${AGENT_CONTENT_MAX.toLocaleString("en-US")} 字` } };
  const requested = body.status === undefined || body.status === null ? null : String(body.status);
  if (requested !== null && !(AGENT_REPORT_STATUSES as readonly string[]).includes(requested)) return { code: 422, json: { error: "status 必須是 in_progress、waiting、done 或 failed" } };
  const count = await db.prepare("SELECT COUNT(*) AS n FROM agent_run_events WHERE run_id=? AND source='agent'").bind(run.id).first<number>("n");
  if ((count ?? 0) >= AGENT_MAX_EVENTS_PER_RUN) return { code: 429, json: { error: `每次派工最多回報 ${AGENT_MAX_EVENTS_PER_RUN} 次` } };
  const status = requested ?? (kind === "result" ? "done" : kind === "question" ? "waiting" : "in_progress");
  const finished = status === "done" || status === "failed";
  await addRunEvent(db, run.id, "agent", kind, content);
  await db.prepare(`UPDATE agent_runs SET status=?,updated_at=CURRENT_TIMESTAMP,completed_at=${finished ? "COALESCE(completed_at,CURRENT_TIMESTAMP)" : "NULL"} WHERE id=?`).bind(status, run.id).run();
  // 需要人決定或有結果時通知派工的人。
  if (kind === "question" || kind === "result" || status === "failed") {
    const title = kind === "question" ? `agent「${run.connection_name}」有問題要你決定` : status === "failed" ? `agent「${run.connection_name}」回報失敗` : `agent「${run.connection_name}」完成了工作`;
    const link = run.task_id ? `/projects/${run.project_id}?task=${run.task_id}` : `/projects/${run.project_id}`;
    await db.prepare("INSERT INTO notifications (id,user_id,type,title,body,link) VALUES (?,?,?,?,?,?)")
      .bind(createId("noti"), run.created_by, "agent_run", title, `${REPORT_LABEL[kind]}｜${run.task_title ?? ""}：${[...content].slice(0, 200).join("")}`, link).run();
  }
  return { code: 200, json: { ok: true, status } };
}

agentCallbackRoutes.post("/:runId", async (c) => {
  if (Number(c.req.header("content-length") ?? 0) > 100_000) return c.json({ error: "回報內容太大" }, 413);
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const run = await c.env.DB.prepare(REPORTABLE_RUN_SQL).bind(c.req.param("runId")).first<ReportableRun & { callback_token_hash: string }>();
  // 不存在、憑證錯誤一律回同樣的 401，不透露派工是否存在。
  if (!run || !token || !constantTimeEqual(await sha256(token), run.callback_token_hash)) return c.json({ error: "憑證無效" }, 401);
  const result = await applyAgentReport(c.env.DB, run, await c.req.json().catch(() => ({})));
  return c.json(result.json, result.code);
});

// ---------- 取件模式：agent 以使用者自己的帳號（經 MCP 連接器）取件、回報 ----------

/** 收件匣：派給取件模式 agent、還沒結束的工作；只列使用者有編輯權的專案（與派工權限相同）。 */
agentRoutes.get("/agent-inbox", async (c) => {
  const user = c.get("user");
  const filter = (c.req.query("agent") ?? "").trim();
  const rows = (await c.env.DB.prepare(`SELECT r.id,r.connection_id,r.connection_name,r.project_id,r.task_id,r.trigger,r.instruction,r.status,r.created_at,u.name AS requested_by,
      p.name AS project_name,t.title AS task_title,t.description AS task_description,t.due_date,s.name AS stage_name
    FROM agent_runs r JOIN agent_connections ac ON ac.id=r.connection_id JOIN projects p ON p.id=r.project_id LEFT JOIN tasks t ON t.id=r.task_id LEFT JOIN stages s ON s.id=t.stage_id LEFT JOIN users u ON u.id=r.created_by
    WHERE r.company_id=? AND ac.delivery='mailbox' AND ac.enabled=1 AND (ac.personal=0 OR ac.created_by=?) AND r.status IN ('sent','in_progress','waiting') AND (?='' OR ac.id=? OR ac.name=?)
    ORDER BY r.created_at LIMIT 200`).bind(user.company_id, user.id, filter, filter, filter).all<Record<string, unknown> & { id: string; project_id: string; task_id: string | null }>()).results;
  const allowed = new Map<string, boolean>();
  const items = [];
  for (const row of rows) {
    if (!allowed.has(row.project_id)) {
      const access = await getProjectAccess(c.env.DB, row.project_id, user);
      allowed.set(row.project_id, Boolean(access && canEditProgress(user, access)));
    }
    if (!allowed.get(row.project_id)) continue;
    const events = (await c.env.DB.prepare("SELECT source,kind,content,created_at FROM agent_run_events WHERE run_id=? AND source!='system' ORDER BY created_at DESC, rowid DESC LIMIT 10").bind(row.id).all()).results.reverse();
    const origin = new URL(c.env.APP_BASE_URL).origin;
    items.push({
      run_id: row.id, agent: row.connection_name, status: row.status, trigger: row.trigger, instruction: row.instruction, requested_by: row.requested_by, created_at: row.created_at,
      project: { id: row.project_id, name: row.project_name, url: `${origin}/projects/${row.project_id}` },
      task: row.task_id ? { id: row.task_id, title: row.task_title, description: row.task_description || null, stage_name: row.stage_name, due_date: row.due_date, url: `${origin}/projects/${row.project_id}?task=${row.task_id}` } : null,
      recent_reports: events,
    });
  }
  return c.json({ runs: items });
});

agentRoutes.post("/agent-runs/:id/report", async (c) => {
  const user = c.get("user");
  if (Number(c.req.header("content-length") ?? 0) > 100_000) return c.json({ error: "回報內容太大" }, 413);
  const run = await c.env.DB.prepare(REPORTABLE_RUN_SQL).bind(c.req.param("id")).first<ReportableRun & { company_id: string; connection_id: string | null }>();
  const access = run && run.company_id === user.company_id ? await getProjectAccess(c.env.DB, run.project_id, user) : null;
  if (!run || !access || !canViewProject(user, access)) return c.json({ error: "找不到派工" }, 404);
  if (!canEditProgress(user, access)) return c.json({ error: "沒有編輯這個專案的權限" }, 403);
  const connection = run.connection_id ? await loadConnection(c.env.DB, run.connection_id, user.company_id) : null;
  if (connection?.personal === 1 && connection.created_by !== user.id) return c.json({ error: "找不到派工" }, 404);
  if (!connection || connection.delivery !== "mailbox") return c.json({ error: "這次派工的 agent 不是取件模式，請由 agent 用派工內容裡的 callback 回報" }, 409);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await applyAgentReport(c.env.DB, run, body);
  if (result.code === 200) await writeAudit(c.env.DB, user, "agent_run_report", "agent_run", run.id, `以 agent「${run.connection_name}」回報${REPORT_LABEL[body.kind as AgentReportKind] ?? ""}：任務「${run.task_title ?? ""}」`);
  return c.json(result.json, result.code);
});
