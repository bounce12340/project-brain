import type { AuthUser, ProjectAccess } from "../types";
import { createId } from "./db";
import { randomToken, sha256 } from "./crypto";
import { canManageProject } from "./permissions";
import { taipeiDate } from "./time";

/**
 * Agent 平台：艾爾水晶派工給外部 agent（以 webhook 呼叫），agent 再用這次派工專用的回報憑證，
 * 把進度、交接、問題與結果寫回任務。
 *
 * 安全設計：
 * - 對方的驗證標頭與簽章金鑰都以 AES-GCM 加密後才存；主金鑰是 Worker secret AGENT_SECRET_KEY，
 *   沒設定就不能建立連結（不會退回明文存放）。
 * - 只能呼叫公開的 https 網址；不跟隨轉址（避免被轉到內網或其他服務）。
 * - 每次派工都附 HMAC-SHA256 簽章，對方可驗證確實來自艾爾水晶、內容沒被改過、時間沒有過舊。
 * - 回報憑證每次派工各一組，只存雜湊；過期、取消後失效。
 * - 每家公司每天的派工次數有上限。
 */

export const AGENT_CALLBACK_TTL_DAYS = 30;
export const AGENT_MAX_EVENTS_PER_RUN = 200;
export const AGENT_CONTENT_MAX = 20_000;
export const AGENT_INSTRUCTION_MAX = 10_000;
export const DEFAULT_AGENT_DAILY_CAP = 200;
const DISPATCH_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [0, 1_000, 3_000];

export type AgentRunStatus = "queued" | "sent" | "failed" | "in_progress" | "waiting" | "done" | "cancelled";
export type AgentReportKind = "progress" | "handoff" | "question" | "result";
export const AGENT_REPORT_KINDS: AgentReportKind[] = ["progress", "handoff", "question", "result"];
export const AGENT_REPORT_STATUSES = ["in_progress", "waiting", "done", "failed"] as const;

export class AgentConfigError extends Error {}

// ---------- 加密 ----------

const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

async function masterKey(env: Env): Promise<CryptoKey> {
  const secret = (env as unknown as { AGENT_SECRET_KEY?: string }).AGENT_SECRET_KEY;
  if (!secret || secret.length < 32) throw new AgentConfigError("Agent 平台尚未設定加密金鑰（AGENT_SECRET_KEY），請系統管理員到 Cloudflare 設定後再建立連結");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`agent-platform:${secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(env: Env, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await masterKey(env), encoder.encode(plaintext)));
  const joined = new Uint8Array(iv.length + cipher.length);
  joined.set(iv); joined.set(cipher, iv.length);
  return `v1:${toBase64(joined)}`;
}

export async function decryptSecret(env: Env, stored: string): Promise<string> {
  if (!stored.startsWith("v1:")) throw new AgentConfigError("金鑰格式不正確");
  const joined = fromBase64(stored.slice(3));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: joined.slice(0, 12) }, await masterKey(env), joined.slice(12));
  return new TextDecoder().decode(plain);
}

export const newSigningSecret = () => `acs_${randomToken(32)}`;

// ---------- 網址檢查 ----------

const BLOCKED_HOST_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home.arpa", ".corp", ".intranet"];

/** 只接受公開的 https 網址：不能是 IP、localhost、內部網域，不能帶帳密，不能指向艾爾水晶自己。 */
export function validateEndpoint(raw: unknown, appBaseUrl: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new AgentConfigError("請填寫 Webhook 網址");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new AgentConfigError("Webhook 網址格式不正確"); }
  if (url.protocol !== "https:") throw new AgentConfigError("Webhook 網址必須是 https://");
  if (url.username || url.password) throw new AgentConfigError("Webhook 網址不能包含帳號密碼，驗證資訊請放在「驗證標頭」");
  if (url.port && url.port !== "443") throw new AgentConfigError("Webhook 網址只能使用標準 https 連接埠");
  const host = url.hostname.toLowerCase();
  if (/^\d+(\.\d+){3}$/.test(host) || host.startsWith("[") || host.includes(":")) throw new AgentConfigError("Webhook 網址不能直接使用 IP，請使用網域名稱");
  if (!host.includes(".") || host === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) throw new AgentConfigError("Webhook 網址必須是公開網域");
  if (host === new URL(appBaseUrl).hostname.toLowerCase()) throw new AgentConfigError("Webhook 不能指向艾爾水晶本身");
  if (url.href.length > 1000) throw new AgentConfigError("Webhook 網址太長");
  return url.href;
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set(["host", "content-type", "content-length", "user-agent", "cookie", "x-aircrystal-signature", "x-aircrystal-run", "x-aircrystal-event"]);
export function validateHeaderName(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !HEADER_NAME.test(raw.trim()) || RESERVED_HEADERS.has(raw.trim().toLowerCase())) throw new AgentConfigError("驗證標頭名稱不正確（例如 Authorization 或 X-Api-Key）");
  return raw.trim();
}

// ---------- 權限 ----------

/** webhook：艾爾水晶主動呼叫；mailbox（取件模式）：放進收件匣，agent 經 MCP 連接器自己取件、回報。 */
export type AgentDelivery = "webhook" | "mailbox";

export interface AgentConnectionRow {
  id: string; company_id: string; project_id: string | null; name: string; kind: string; delivery: AgentDelivery; endpoint_url: string;
  auth_header_name: string | null; auth_header_ciphertext: string | null; signing_secret_ciphertext: string;
  enabled: number; personal: number; created_by: string; created_at: string; updated_at: string;
}

/** 全公司共用的連結只有公司管理員能管；專案專用的連結由專案負責人或管理員管理。 */
export function canManageAgentConnection(user: AuthUser, connection: Pick<AgentConnectionRow, "company_id" | "project_id">, projectAccess: ProjectAccess | null): boolean {
  if (connection.company_id !== user.company_id) return false;
  if (connection.project_id === null) return user.role === "admin";
  return Boolean(projectAccess) && canManageProject(user, projectAccess!);
}

/** 這個連結能不能拿來替這個專案派工：同公司、啟用中、全公司共用或就是這個專案的。 */
/** 能不能派工：同公司、啟用中、範圍涵蓋這個專案；個人專用的只有建立者本人（requesterId）能派。 */
export function connectionUsableFor(connection: Pick<AgentConnectionRow, "company_id" | "project_id" | "enabled" | "personal" | "created_by">, projectId: string, companyId: string, requesterId: string): boolean {
  return connection.company_id === companyId && connection.enabled === 1 && (connection.project_id === null || connection.project_id === projectId)
    && (connection.personal !== 1 || connection.created_by === requesterId);
}

// ---------- 每日上限 ----------

export class AgentQuotaError extends Error {}

export async function chargeAgentDispatch(env: Env, companyId: string): Promise<void> {
  const raw = Number((env as unknown as Record<string, unknown>).AGENT_DAILY_DISPATCH_CAP);
  const cap = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_AGENT_DAILY_CAP;
  const row = await env.DB.prepare(`INSERT INTO agent_usage (company_id,day,calls) VALUES (?,?,1)
    ON CONFLICT(company_id,day) DO UPDATE SET calls=calls+1 WHERE calls<? RETURNING calls`).bind(companyId, taipeiDate(), cap).first<{ calls: number }>();
  if (!row) throw new AgentQuotaError(`貴公司今天的 agent 派工次數已達上限（${cap} 次），請明天再試`);
}

// ---------- 簽章與派工 ----------

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 簽章標頭：t=Unix 秒,v1=HMAC-SHA256(簽章金鑰, "t.內容")。對方應驗證簽章並拒絕超過 5 分鐘的請求。 */
export async function signatureHeader(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}`;
}

export async function addRunEvent(db: D1Database, runId: string, source: "system" | "agent" | "user", kind: string, content: string): Promise<void> {
  await db.prepare("INSERT INTO agent_run_events (id,run_id,source,kind,content) VALUES (?,?,?,?,?)").bind(createId("are"), runId, source, kind, content).run();
}

export interface DispatchContext {
  run: { id: string; instruction: string; created_at: string; callbackToken: string };
  connection: AgentConnectionRow;
  project: { id: string; name: string };
  task: { id: string; title: string; description: string | null; stage_name: string | null; due_date: string | null } | null;
  requestedBy: { id: string; name: string };
  baseUrl: string;
}

export function dispatchPayload(context: DispatchContext): Record<string, unknown> {
  const origin = new URL(context.baseUrl).origin;
  const expires = new Date(Date.parse(context.run.created_at.includes("T") ? context.run.created_at : `${context.run.created_at.replace(" ", "T")}Z`) + AGENT_CALLBACK_TTL_DAYS * 86_400_000).toISOString();
  return {
    event: "agent.run",
    run_id: context.run.id,
    agent: { id: context.connection.id, name: context.connection.name },
    project: { id: context.project.id, name: context.project.name, url: `${origin}/projects/${context.project.id}` },
    task: context.task ? { ...context.task, url: `${origin}/projects/${context.project.id}?task=${context.task.id}` } : null,
    instruction: context.run.instruction,
    requested_by: context.requestedBy.name,
    created_at: context.run.created_at,
    callback: {
      url: `${origin}/agent-callback/${context.run.id}`,
      method: "POST",
      authorization: `Bearer ${context.run.callbackToken}`,
      expires_at: expires,
      body: { kind: "progress | handoff | question | result", content: "Markdown 文字", status: "in_progress | waiting | done | failed（選填）" },
    },
  };
}

/**
 * 送出 webhook：逾時 10 秒，不跟隨轉址；網路錯誤、429 與 5xx 最多重試 3 次，其他 4xx 不重試。
 * 結果寫回 agent_runs 與時間軸。不丟例外（在背景執行）。
 */
export async function deliverRun(env: Env, context: DispatchContext, fetcher: typeof fetch = (...args) => fetch(...args), delays: number[] = RETRY_DELAYS_MS): Promise<{ ok: boolean; status?: number; error?: string }> {
  const body = JSON.stringify(dispatchPayload(context));
  let lastError = "";
  let attempts = 0;
  for (const delay of delays) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    attempts += 1;
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": "AirCrystal-Agent-Platform/1",
        "X-AirCrystal-Event": "agent.run",
        "X-AirCrystal-Run": context.run.id,
        "X-AirCrystal-Signature": await signatureHeader(await decryptSecret(env, context.connection.signing_secret_ciphertext), body),
      };
      if (context.connection.auth_header_name && context.connection.auth_header_ciphertext) headers[context.connection.auth_header_name] = await decryptSecret(env, context.connection.auth_header_ciphertext);
      const response = await fetcher(context.connection.endpoint_url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS) });
      if (response.ok) {
        await env.DB.prepare("UPDATE agent_runs SET status=CASE WHEN status='queued' THEN 'sent' ELSE status END, attempts=?, last_error=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(attempts, context.run.id).run();
        await addRunEvent(env.DB, context.run.id, "system", "dispatch", `已送出給「${context.connection.name}」（HTTP ${response.status}）`);
        return { ok: true, status: response.status };
      }
      lastError = response.status >= 300 && response.status < 400 ? `對方回應轉址（HTTP ${response.status}），基於安全不跟隨` : `對方回應 HTTP ${response.status}`;
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      if (error instanceof AgentConfigError) { lastError = error.message; break; }
      lastError = error instanceof Error && error.name === "TimeoutError" ? "對方超過 10 秒沒有回應" : "連線失敗";
    }
  }
  await env.DB.prepare("UPDATE agent_runs SET status='failed', attempts=?, last_error=?, updated_at=CURRENT_TIMESTAMP, completed_at=CURRENT_TIMESTAMP WHERE id=? AND status='queued'").bind(attempts, lastError, context.run.id).run();
  await addRunEvent(env.DB, context.run.id, "system", "error", `派工失敗：${lastError}（共嘗試 ${attempts} 次）`);
  return { ok: false, error: lastError };
}

export async function newCallbackToken(): Promise<{ token: string; hash: string }> {
  const token = `acb_${randomToken(32)}`;
  return { token, hash: await sha256(token) };
}

/** 比對雜湊字串（長度固定的 hex），不因第一個不同的字元就提早結束。 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

// ---------- 建立派工、送出（手動、規則、排程、AI 小幫手共用） ----------

export type AgentTrigger = "manual" | "rule" | "schedule" | "assistant";

/**
 * 建立一筆派工（尚未送出）。先扣每日次數，超過就丟 AgentQuotaError。
 * 回報憑證在真正送出時才產生（見 dispatchAgentRun），這裡先放一個不可能被猜中的雜湊。
 */
export async function createAgentRun(env: Env, input: { companyId: string; connection: Pick<AgentConnectionRow, "id" | "name">; projectId: string; taskId: string | null; trigger: AgentTrigger; instruction: string; createdBy: string }): Promise<string> {
  await chargeAgentDispatch(env, input.companyId);
  const id = createId("arun");
  await env.DB.prepare("INSERT INTO agent_runs (id,company_id,connection_id,connection_name,project_id,task_id,trigger,instruction,callback_token_hash,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(id, input.companyId, input.connection.id, input.connection.name, input.projectId, input.taskId, input.trigger, input.instruction, await sha256(randomToken(32)), input.createdBy).run();
  return id;
}

/**
 * 送出一筆排隊中的派工：重新讀取 agent 連結（可能已停用或刪除）、產生這次的回報憑證、呼叫 webhook。
 * 只處理 status='queued' 且還沒送過的派工，重複呼叫不會重送。
 */
export async function dispatchAgentRun(env: Env, runId: string, fetcher?: typeof fetch, delays?: number[]): Promise<{ ok: boolean; error?: string }> {
  const run = await env.DB.prepare(`SELECT r.id,r.company_id,r.connection_id,r.project_id,r.task_id,r.instruction,r.created_at,r.created_by,p.name AS project_name,u.name AS requester_name
    FROM agent_runs r JOIN projects p ON p.id=r.project_id LEFT JOIN users u ON u.id=r.created_by WHERE r.id=? AND r.status='queued' AND r.attempts=0`).bind(runId)
    .first<{ id: string; company_id: string; connection_id: string | null; project_id: string; task_id: string | null; instruction: string; created_at: string; created_by: string; project_name: string; requester_name: string | null }>();
  if (!run) return { ok: false, error: "not_queued" };
  const connection = run.connection_id ? await env.DB.prepare("SELECT * FROM agent_connections WHERE id=? AND company_id=?").bind(run.connection_id, run.company_id).first<AgentConnectionRow>() : null;
  if (!connection || !connectionUsableFor(connection, run.project_id, run.company_id, run.created_by)) {
    await env.DB.prepare("UPDATE agent_runs SET status='failed',last_error=?,updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=?").bind("agent 已停用或已刪除", run.id).run();
    await addRunEvent(env.DB, run.id, "system", "error", "派工失敗：agent 已停用或已刪除");
    return { ok: false, error: "agent 已停用或已刪除" };
  }
  if (connection.delivery === "mailbox") {
    // 取件模式不呼叫外部網址：標成已送出（attempts=1，排程器不會重送），等 agent 經連接器取件。
    await env.DB.prepare("UPDATE agent_runs SET status='sent',attempts=1,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='queued'").bind(run.id).run();
    await addRunEvent(env.DB, run.id, "system", "dispatch", `已放入「${connection.name}」的收件匣，等待 agent 經艾爾水晶連接器取件`);
    return { ok: true };
  }
  const task = run.task_id ? await env.DB.prepare("SELECT t.id,t.title,t.description,t.due_date,s.name AS stage_name FROM tasks t LEFT JOIN stages s ON s.id=t.stage_id WHERE t.id=?").bind(run.task_id)
    .first<{ id: string; title: string; description: string; due_date: string | null; stage_name: string | null }>() : null;
  const callback = await newCallbackToken();
  await env.DB.prepare("UPDATE agent_runs SET callback_token_hash=? WHERE id=?").bind(callback.hash, run.id).run();
  return deliverRun(env, {
    run: { id: run.id, instruction: run.instruction, created_at: run.created_at, callbackToken: callback.token }, connection,
    project: { id: run.project_id, name: run.project_name },
    task: task ? { id: task.id, title: task.title, description: task.description || null, stage_name: task.stage_name, due_date: task.due_date } : null,
    requestedBy: { id: run.created_by, name: run.requester_name ?? "" }, baseUrl: env.APP_BASE_URL,
  }, fetcher, delays);
}

/** 補送：規則在沒有 env 的地方觸發時只建立派工，由排程每 10 分鐘把超過 1 分鐘還沒送的派工送出。 */
export async function dispatchPendingRuns(env: Env, limit = 20): Promise<number> {
  const rows = (await env.DB.prepare("SELECT id FROM agent_runs WHERE status='queued' AND attempts=0 AND created_at <= datetime('now','-1 minute') ORDER BY created_at LIMIT ?").bind(limit).all<{ id: string }>()).results;
  let sent = 0;
  for (const row of rows) if ((await dispatchAgentRun(env, row.id)).ok) sent += 1;
  return sent;
}

// ---------- 排程 ----------

export type ScheduleFrequency = "daily" | "weekly" | "monthly";
export interface ScheduleTiming { frequency: ScheduleFrequency; weekday: number | null; month_day: number | null; time_of_day: string }

const TAIPEI_OFFSET_MS = 8 * 3_600_000;

/** 下一次執行時間（UTC ISO）：台北時間的 time_of_day；每週看 weekday（0＝週日），每月看 month_day（1–28）。一定晚於 from。 */
export function nextScheduleRun(timing: ScheduleTiming, from: Date = new Date()): string {
  const [hour, minute] = timing.time_of_day.split(":").map(Number);
  const local = new Date(from.getTime() + TAIPEI_OFFSET_MS);
  for (let offset = 0; offset <= 62; offset += 1) {
    const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + offset, hour, minute));
    const candidate = new Date(day.getTime() - TAIPEI_OFFSET_MS);
    if (candidate.getTime() <= from.getTime()) continue;
    if (timing.frequency === "weekly" && day.getUTCDay() !== timing.weekday) continue;
    if (timing.frequency === "monthly" && day.getUTCDate() !== timing.month_day) continue;
    return candidate.toISOString();
  }
  throw new AgentConfigError("無法計算下次執行時間");
}

export function validateScheduleTiming(body: Record<string, unknown>): ScheduleTiming {
  const frequency = body.frequency;
  if (frequency !== "daily" && frequency !== "weekly" && frequency !== "monthly") throw new AgentConfigError("頻率必須是每天、每週或每月");
  const time = typeof body.time_of_day === "string" ? body.time_of_day.trim() : "";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new AgentConfigError("時間格式須為 HH:MM（台北時間）");
  const weekday = frequency === "weekly" ? Number(body.weekday) : null;
  if (frequency === "weekly" && !(Number.isInteger(weekday) && weekday! >= 0 && weekday! <= 6)) throw new AgentConfigError("請選擇星期幾");
  const monthDay = frequency === "monthly" ? Number(body.month_day) : null;
  if (frequency === "monthly" && !(Number.isInteger(monthDay) && monthDay! >= 1 && monthDay! <= 28)) throw new AgentConfigError("每月的日期須為 1 到 28 日");
  return { frequency, weekday, month_day: monthDay, time_of_day: time };
}

/** 排程器（每 10 分鐘）：執行到期的排程派工，再補送還沒送出的派工。 */
export async function runAgentScheduler(env: Env, now: Date = new Date()): Promise<{ scheduled: number; skipped: number; sent: number }> {
  const due = (await env.DB.prepare(`SELECT s.*,t.id AS task_exists FROM agent_schedules s LEFT JOIN tasks t ON t.id=s.task_id
    WHERE s.enabled=1 AND s.next_run_at <= ? ORDER BY s.next_run_at LIMIT 50`).bind(now.toISOString()).all<ScheduleTiming & { id: string; company_id: string; project_id: string; task_id: string; connection_id: string; instruction: string; created_by: string; task_exists: string | null }>()).results;
  let scheduled = 0;
  let skipped = 0;
  for (const schedule of due) {
    // 先推進下次時間，就算這次失敗也不會每 10 分鐘重複觸發。
    await env.DB.prepare("UPDATE agent_schedules SET next_run_at=?,last_run_at=? WHERE id=?").bind(nextScheduleRun(schedule, now), now.toISOString(), schedule.id).run();
    const connection = await env.DB.prepare("SELECT id,name,company_id,project_id,enabled,personal,created_by FROM agent_connections WHERE id=?").bind(schedule.connection_id).first<Pick<AgentConnectionRow, "id" | "name" | "company_id" | "project_id" | "enabled" | "personal" | "created_by">>();
    if (!schedule.task_exists || !connection || !connectionUsableFor(connection, schedule.project_id, schedule.company_id, schedule.created_by)) { skipped += 1; continue; }
    try {
      const runId = await createAgentRun(env, { companyId: schedule.company_id, connection, projectId: schedule.project_id, taskId: schedule.task_id, trigger: "schedule", instruction: schedule.instruction, createdBy: schedule.created_by });
      await dispatchAgentRun(env, runId);
      scheduled += 1;
    } catch (error) {
      if (!(error instanceof AgentQuotaError)) throw error;
      skipped += 1;
    }
  }
  const sent = await dispatchPendingRuns(env);
  return { scheduled, skipped, sent };
}
