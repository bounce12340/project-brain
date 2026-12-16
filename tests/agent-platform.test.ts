import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { sha256 } from "../worker/services/crypto";
import { decryptSecret, deliverRun, encryptSecret, nextScheduleRun, runAgentScheduler, signatureHeader, validateEndpoint, validateScheduleTiming } from "../worker/services/agent-platform";
import { internalApi } from "../worker/mcp/internal-api";
import { MCP_TOOLS, type ToolContext } from "../worker/mcp/tools";
import type { AuthUser } from "../worker/types";
import { createTestD1 } from "./helpers/d1-sqlite";
import { createMemoryKV } from "./helpers/memory-kv";

/** Agent 平台：連結管理、派工、回報。外部呼叫一律用假的 fetch，不連外。 */

const BASE = "https://brain.test";
const KEY = "k".repeat(48);
let env: Env;
let pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); }, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
const sessions: Record<string, string> = {};
let calls: Array<{ url: string; init: RequestInit & { headers: Record<string, string> } }>;
let reply: () => Response;

async function request(as: string | null, path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  if (as) headers.set("Cookie", sessions[as]);
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  if (init.method && init.method !== "GET" && path.startsWith("/api")) headers.set("Origin", BASE);
  const response = await worker.fetch(new Request(`${BASE}${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body }), env, ctx);
  // 背景派工（waitUntil）跑完再回，測試才看得到送出的內容。
  await Promise.all(pending.splice(0));
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const post = (as: string, path: string, json: unknown) => request(as, path, { method: "POST", json });
const patch = (as: string, path: string, json: unknown) => request(as, path, { method: "PATCH", json });
const one = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).first<Record<string, any>>();
const callback = (runId: string, token: string, json: unknown) => request(null, `/agent-callback/${runId}`, { method: "POST", json, headers: { Authorization: `Bearer ${token}` } });

beforeEach(async () => {
  calls = [];
  pending = [];
  reply = () => new Response("ok", { status: 200 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit & { headers: Record<string, string> }) => { calls.push({ url, init }); return reply(); });
  const { db } = createTestD1();
  env = { DB: db, OAUTH_KV: createMemoryKV(), APP_BASE_URL: BASE, AGENT_SECRET_KEY: KEY } as unknown as Env;
  await db.batch([
    db.prepare("UPDATE users SET must_change_password=0"),
    db.prepare("INSERT INTO companies (id,name,status) VALUES ('co_b','B 公司','active')"),
    db.prepare("INSERT INTO groups (id,name,type,company_id) VALUES ('grp_b','RA/PV組','general','co_b')"),
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,group_id,must_change_password) VALUES ('owner','owner@t.test','負責人','x','member','grp_general',0),('peer','peer@t.test','同組成員','x','member','grp_general',0),('intern','intern@t.test','實習生','x','intern','grp_general',0),('b_admin','b@t.test','B 管理員','x','admin','grp_b',0)"),
    db.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,last_activity_at) VALUES ('prj_a','A 專案','','grp_general','owner','group','active',0,datetime('now')),('prj_secret','機密','','grp_general','usr_admin','private','active',0,datetime('now'))"),
    db.prepare("INSERT INTO stages (id,project_id,name,color,position) VALUES ('stg_a','prj_a','進行中','#888',0),('stg_s','prj_secret','進行中','#888',0)"),
    db.prepare("INSERT INTO tasks (id,project_id,stage_id,title,description,position) VALUES ('tsk_a','prj_a','stg_a','整理 CMC 文件','依 ICH M4Q',0),('tsk_s','prj_secret','stg_s','機密工作','',0)"),
  ]);
  for (const id of ["usr_admin", "owner", "peer", "intern", "b_admin"]) {
    const token = `session-${id}-${Math.random()}`;
    await db.prepare("INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)").bind(await sha256(token), id, new Date(Date.now() + 86_400_000).toISOString()).run();
    sessions[id] = `sid=${token}`;
  }
});
afterEach(() => vi.unstubAllGlobals());

async function createAgent(as = "usr_admin", extra: Record<string, unknown> = {}) {
  return post(as, "/api/agents", { name: "n8n 文件助手", endpoint: "https://hooks.example.com/agent", auth_header_name: "Authorization", auth_header_value: "Bearer secret-123", ...extra });
}

/** 派工並從送出的內容取回回報憑證（真實情況下對方從 webhook 內容拿到）。 */
async function dispatch(agentId: string, as = "owner", taskId = "tsk_a") {
  const response = await post(as, `/api/tasks/${taskId}/agent-runs`, { agent_id: agentId, instruction: "請整理 3.2.P.5 的規格表" });
  const sent = calls.at(-1);
  const payload = sent ? JSON.parse(String(sent.init.body)) : null;
  return { response, payload, token: payload?.callback.authorization.replace("Bearer ", "") as string };
}

describe("連結管理", () => {
  it("管理員建立全公司共用的 agent：金鑰加密存放、簽章金鑰只顯示一次、清單不回金鑰", async () => {
    const created = await createAgent();
    expect(created.status).toBe(201);
    expect(created.body.signing_secret).toMatch(/^acs_/);
    const row = await one("SELECT * FROM agent_connections WHERE id=?", created.body.id);
    expect(row!.auth_header_ciphertext).toMatch(/^v1:/);
    expect(row!.auth_header_ciphertext).not.toContain("secret-123");
    expect(await decryptSecret(env, row!.auth_header_ciphertext)).toBe("Bearer secret-123");
    expect(await decryptSecret(env, row!.signing_secret_ciphertext)).toBe(created.body.signing_secret);
    const list = await request("peer", "/api/agents");
    expect(JSON.stringify(list.body)).not.toMatch(/secret-123|acs_|v1:/);
    // 非管理者只看到網域，不看到完整網址（網址本身常是憑證）。
    expect(list.body.connections[0]).toMatchObject({ name: "n8n 文件助手", endpoint: "hooks.example.com", can_manage: false, has_auth_header: true });
    expect((await request("usr_admin", "/api/agents")).body.connections[0]).toMatchObject({ endpoint: "https://hooks.example.com/agent", auth_header_name: "Authorization", can_manage: true });
    expect(await one("SELECT summary FROM audit_log WHERE action='agent_connection_create'")).toEqual({ summary: "新增 agent「n8n 文件助手」（全公司共用，hooks.example.com）" });
  });

  it("權限：一般成員不能建全公司共用；專案負責人可以建自己專案的；看不到的專案的 agent 不會列出", async () => {
    expect((await createAgent("owner")).status).toBe(403);
    expect((await createAgent("peer", { project_id: "prj_a" })).status).toBe(403);
    expect((await createAgent("owner", { project_id: "prj_a" })).status).toBe(201);
    expect((await createAgent("owner", { project_id: "prj_secret" })).status).toBe(404);
    await createAgent("usr_admin", { name: "機密專案 agent", project_id: "prj_secret" });
    expect((await request("peer", "/api/agents")).body.connections.map((row: { name: string }) => row.name)).toEqual(["n8n 文件助手"]);
    // 別家公司看不到、改不到。
    expect((await request("b_admin", "/api/agents")).body.connections).toEqual([]);
    const id = (await one("SELECT id FROM agent_connections WHERE project_id='prj_a'"))!.id;
    expect((await patch("b_admin", `/api/agents/${id}`, { enabled: false })).status).toBe(404);
    expect((await patch("peer", `/api/agents/${id}`, { enabled: false })).status).toBe(403);
    expect((await patch("owner", `/api/agents/${id}`, { enabled: false })).status).toBe(200);
  });

  it("網址與標頭檢查：只收公開 https、不收 IP／內網／帳密／自己；保留標頭不能用", async () => {
    for (const bad of ["http://hooks.example.com/a", "https://127.0.0.1/a", "https://10.0.0.5/x", "https://[::1]/x", "https://localhost/x", "https://svc.internal/x", "https://user:pw@hooks.example.com/x", "https://hooks.example.com:8443/x", "https://brain.test/api/x", "ftp://x.example.com"]) {
      expect(() => validateEndpoint(bad, BASE), bad).toThrow();
    }
    expect(validateEndpoint("https://n8n.example.com/webhook/abc?x=1", BASE)).toBe("https://n8n.example.com/webhook/abc?x=1");
    expect((await createAgent("usr_admin", { auth_header_name: "Cookie" })).status).toBe(422);
    expect((await createAgent("usr_admin", { auth_header_name: "X-Api-Key", auth_header_value: "" })).status).toBe(422);
  });

  it("沒設定加密主金鑰時拒絕建立，不會以明文存放", async () => {
    env = { ...env, AGENT_SECRET_KEY: undefined } as unknown as Env;
    const created = await createAgent();
    expect(created.status).toBe(422);
    expect(created.body.error).toContain("AGENT_SECRET_KEY");
    expect(await one("SELECT COUNT(*) AS n FROM agent_connections")).toEqual({ n: 0 });
  });

  it("重設簽章金鑰、更換驗證標頭值、刪除（派工紀錄保留）", async () => {
    const { body } = await createAgent();
    const rotated = await patch("usr_admin", `/api/agents/${body.id}`, { rotate_signing_secret: true, auth_header_value: "Bearer new" });
    expect(rotated.body.signing_secret).toMatch(/^acs_/);
    expect(rotated.body.signing_secret).not.toBe(body.signing_secret);
    const row = await one("SELECT * FROM agent_connections WHERE id=?", body.id);
    expect(await decryptSecret(env, row!.auth_header_ciphertext)).toBe("Bearer new");
    await dispatch(body.id);
    expect((await request("usr_admin", `/api/agents/${body.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await one("SELECT connection_id,connection_name FROM agent_runs")).toEqual({ connection_id: null, connection_name: "n8n 文件助手" });
  });
});

describe("派工", () => {
  it("送出的 webhook：內容含專案、任務、指示與回報方式；附驗證標頭與可驗證的簽章；不跟隨轉址", async () => {
    const agent = (await createAgent()).body;
    const { response, payload } = await dispatch(agent.id);
    expect(response.status).toBe(202);
    const sent = calls[0];
    expect(sent.url).toBe("https://hooks.example.com/agent");
    expect(sent.init.redirect).toBe("manual");
    expect(sent.init.headers.Authorization).toBe("Bearer secret-123");
    expect(payload).toMatchObject({ event: "agent.run", agent: { name: "n8n 文件助手" }, project: { id: "prj_a", name: "A 專案", url: `${BASE}/projects/prj_a` }, task: { id: "tsk_a", title: "整理 CMC 文件", description: "依 ICH M4Q", stage_name: "進行中" }, instruction: "請整理 3.2.P.5 的規格表", requested_by: "負責人" });
    expect(payload.callback.url).toBe(`${BASE}/agent-callback/${response.body.id}`);
    const [, timestamp] = /t=(\d+)/.exec(sent.init.headers["X-AirCrystal-Signature"])!;
    expect(sent.init.headers["X-AirCrystal-Signature"]).toBe(await signatureHeader(agent.signing_secret, String(sent.init.body), Number(timestamp)));
    expect(await one("SELECT status,attempts FROM agent_runs")).toEqual({ status: "sent", attempts: 1 });
    // 回報憑證只存雜湊。
    expect((await one("SELECT callback_token_hash FROM agent_runs"))!.callback_token_hash).toBe(await sha256(payload.callback.authorization.slice(7)));
  });

  it("權限：要能編輯專案；實習生、別家公司、看不到的專案都不行；別的專案的專用 agent 不能用；停用的不能用", async () => {
    const shared = (await createAgent()).body.id;
    expect((await post("intern", "/api/tasks/tsk_a/agent-runs", { agent_id: shared, instruction: "x" })).status).toBe(404);
    expect((await post("b_admin", "/api/tasks/tsk_a/agent-runs", { agent_id: shared, instruction: "x" })).status).toBe(404);
    expect((await post("peer", "/api/tasks/tsk_secret/agent-runs", { agent_id: shared, instruction: "x" })).status).toBe(404);
    const secretOnly = (await createAgent("usr_admin", { name: "機密專用", project_id: "prj_secret" })).body.id;
    expect((await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: secretOnly, instruction: "x" })).status).toBe(404);
    await patch("usr_admin", `/api/agents/${shared}`, { enabled: false });
    expect((await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: shared, instruction: "x" })).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("失敗處理：5xx 會重試，4xx 不重試，轉址不跟隨；失敗寫進時間軸", async () => {
    const agent = (await createAgent()).body;
    const row = (await one("SELECT * FROM agent_connections WHERE id=?", agent.id)) as any;
    await env.DB.prepare("INSERT INTO agent_runs (id,company_id,connection_id,connection_name,project_id,task_id,instruction,callback_token_hash,created_by) VALUES ('r1','co_uic',?,?,'prj_a','tsk_a','x','h','owner')").bind(agent.id, row.name).run();
    const context = { run: { id: "r1", instruction: "x", created_at: new Date().toISOString(), callbackToken: "t" }, connection: row, project: { id: "prj_a", name: "A" }, task: null, requestedBy: { id: "owner", name: "負責人" }, baseUrl: BASE };
    let count = 0;
    const flaky = (async () => { count += 1; return new Response("", { status: 503 }); }) as unknown as typeof fetch;
    expect(await deliverRun(env, context, flaky, [0, 0, 0])).toEqual({ ok: false, error: "對方回應 HTTP 503" });
    expect(count).toBe(3);
    expect(await one("SELECT status,attempts,last_error FROM agent_runs WHERE id='r1'")).toEqual({ status: "failed", attempts: 3, last_error: "對方回應 HTTP 503" });
    await env.DB.prepare("UPDATE agent_runs SET status='queued' WHERE id='r1'").run();
    count = 0;
    const redirect = (async () => { count += 1; return new Response(null, { status: 302, headers: { Location: "http://10.0.0.1/" } }); }) as unknown as typeof fetch;
    expect((await deliverRun(env, context, redirect, [0, 0, 0])).error).toContain("不跟隨");
    expect(count).toBe(1);
    expect((await one("SELECT content FROM agent_run_events WHERE run_id='r1' AND kind='error' ORDER BY rowid DESC LIMIT 1"))!.content).toContain("共嘗試 1 次");
  });

  it("每日上限：超過回 429，不送出", async () => {
    env = { ...env, AGENT_DAILY_DISPATCH_CAP: "1" } as unknown as Env;
    const agent = (await createAgent()).body.id;
    expect((await dispatch(agent)).response.status).toBe(202);
    const second = await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: agent, instruction: "x" });
    expect(second.status).toBe(429);
    expect(calls).toHaveLength(1);
  });
});

describe("agent 回報", () => {
  it("用派工專用憑證回報進度、問題、結果；狀態跟著改；問題與結果通知派工的人；任務上看得到時間軸", async () => {
    const agent = (await createAgent()).body.id;
    const { response, token } = await dispatch(agent);
    const runId = response.body.id;
    expect((await callback(runId, token, { kind: "progress", content: "已讀完 3.2.P.5 草稿" })).body).toEqual({ ok: true, status: "in_progress" });
    expect((await callback(runId, token, { kind: "question", content: "**規格上限**要用 USP 還是 EP？" })).body.status).toBe("waiting");
    expect(await one("SELECT user_id,type,title,link FROM notifications WHERE type='agent_run' ORDER BY rowid DESC LIMIT 1")).toEqual({ user_id: "owner", type: "agent_run", title: "agent「n8n 文件助手」有問題要你決定", link: "/projects/prj_a?task=tsk_a" });
    expect((await callback(runId, token, { kind: "handoff", content: "交接：表格在共用資料夾" })).body.status).toBe("in_progress");
    expect((await callback(runId, token, { kind: "result", content: "完成，共 12 項規格" })).body.status).toBe("done");
    expect((await one("SELECT completed_at FROM agent_runs WHERE id=?", runId))!.completed_at).not.toBeNull();
    const view = await request("peer", "/api/tasks/tsk_a/agent-runs");
    expect(view.body.runs[0].status).toBe("done");
    expect(view.body.runs[0].events.map((event: { kind: string }) => event.kind)).toEqual(["dispatch", "progress", "question", "handoff", "result"]);
    expect(view.body.runs[0]).not.toHaveProperty("callback_token_hash");
  });

  it("憑證錯誤、別次派工的憑證、不存在的派工一律 401；取消後 409；欄位與數量檢查", async () => {
    const agent = (await createAgent()).body.id;
    const first = await dispatch(agent);
    const second = await dispatch(agent);
    expect((await callback(first.response.body.id, "acb_wrong", { kind: "progress", content: "x" })).status).toBe(401);
    expect((await callback(first.response.body.id, second.token, { kind: "progress", content: "x" })).status).toBe(401);
    expect((await callback("arun_nope", first.token, { kind: "progress", content: "x" })).status).toBe(401);
    expect((await request(null, `/agent-callback/${first.response.body.id}`, { method: "POST", json: { kind: "progress", content: "x" } })).status).toBe(401);
    expect((await callback(first.response.body.id, first.token, { kind: "delete_all", content: "x" })).status).toBe(422);
    expect((await callback(first.response.body.id, first.token, { kind: "progress", content: "" })).status).toBe(422);
    expect((await callback(first.response.body.id, first.token, { kind: "progress", content: "x", status: "cancelled" })).status).toBe(422);
    expect((await callback(first.response.body.id, first.token, { kind: "progress", content: "字".repeat(20_001) })).status).toBe(422);
    // 只有派工的人、專案負責人或管理員能取消。
    expect((await post("peer", `/api/agent-runs/${first.response.body.id}/cancel`, {})).status).toBe(403);
    expect((await post("owner", `/api/agent-runs/${first.response.body.id}/cancel`, {})).status).toBe(200);
    expect((await callback(first.response.body.id, first.token, { kind: "result", content: "x" })).status).toBe(409);
  });

  it("過期的憑證回 410", async () => {
    const agent = (await createAgent()).body.id;
    const { response, token } = await dispatch(agent);
    await env.DB.prepare("UPDATE agent_runs SET created_at=datetime('now','-31 days') WHERE id=?").bind(response.body.id).run();
    expect((await callback(response.body.id, token, { kind: "progress", content: "x" })).status).toBe(410);
  });
});

describe("加密", () => {
  it("同一明文每次密文不同；換主金鑰就解不開", async () => {
    const a = await encryptSecret(env, "token");
    const b = await encryptSecret(env, "token");
    expect(a).not.toBe(b);
    expect(await decryptSecret(env, a)).toBe("token");
    await expect(decryptSecret({ ...env, AGENT_SECRET_KEY: "z".repeat(48) } as unknown as Env, a)).rejects.toThrow();
  });
});

// ---------- PR B：排程、自動化規則、AI 工具 ----------

describe("排程時間計算", () => {
  it("每天／每週／每月都以台北時間計算，且一定在現在之後", () => {
    // 2026-12-16 是星期三；台北 09:00 = UTC 01:00
    const now = new Date("2026-12-16T00:30:00Z");
    expect(nextScheduleRun({ frequency: "daily", weekday: null, month_day: null, time_of_day: "09:00" }, now)).toBe("2026-12-16T01:00:00.000Z");
    expect(nextScheduleRun({ frequency: "daily", weekday: null, month_day: null, time_of_day: "08:00" }, now)).toBe("2026-12-17T00:00:00.000Z");
    expect(nextScheduleRun({ frequency: "weekly", weekday: 1, month_day: null, time_of_day: "09:00" }, now)).toBe("2026-12-21T01:00:00.000Z");
    expect(nextScheduleRun({ frequency: "weekly", weekday: 3, month_day: null, time_of_day: "09:00" }, now)).toBe("2026-12-16T01:00:00.000Z");
    expect(nextScheduleRun({ frequency: "monthly", weekday: null, month_day: 1, time_of_day: "09:00" }, now)).toBe("2027-01-01T01:00:00.000Z");
    expect(nextScheduleRun({ frequency: "monthly", weekday: null, month_day: 16, time_of_day: "09:00" }, new Date("2026-12-16T01:00:00Z"))).toBe("2027-01-16T01:00:00.000Z");
  });

  it("拒絕不正確的頻率與時間", () => {
    expect(() => validateScheduleTiming({ frequency: "hourly", time_of_day: "09:00" })).toThrow();
    expect(() => validateScheduleTiming({ frequency: "daily", time_of_day: "25:00" })).toThrow();
    expect(() => validateScheduleTiming({ frequency: "weekly", weekday: 7, time_of_day: "09:00" })).toThrow();
    expect(() => validateScheduleTiming({ frequency: "monthly", month_day: 31, time_of_day: "09:00" })).toThrow();
    expect(validateScheduleTiming({ frequency: "weekly", weekday: 0, time_of_day: "07:30" })).toMatchObject({ frequency: "weekly", weekday: 0, month_day: null, time_of_day: "07:30" });
  });
});

describe("排程派工", () => {
  it("有編輯權的人可以建立排程；到期時由排程器派工，並排定下一次", async () => {
    const agent = await createAgent();
    // 實習生看不到沒被邀請的專案：當作不存在
    expect((await post("intern", "/api/tasks/tsk_a/agent-schedules", { agent_id: agent.body.id, instruction: "每週整理", frequency: "weekly", weekday: 1, time_of_day: "09:00" })).status).toBe(404);
    const created = await post("owner", "/api/tasks/tsk_a/agent-schedules", { agent_id: agent.body.id, instruction: "每週整理進度", frequency: "weekly", weekday: 1, time_of_day: "09:00" });
    expect(created.status).toBe(201);
    const listed = await request("owner", "/api/tasks/tsk_a/agent-runs");
    expect(listed.body.schedules).toHaveLength(1);
    expect(listed.body.schedules[0]).toMatchObject({ agent_name: "n8n 文件助手", frequency: "weekly", can_manage: true });

    // 還沒到期：不派工
    expect(await runAgentScheduler(env, new Date())).toMatchObject({ scheduled: 0 });
    await env.DB.prepare("UPDATE agent_schedules SET next_run_at=? WHERE id=?").bind(new Date(Date.now() - 60_000).toISOString(), created.body.id).run();
    expect(await runAgentScheduler(env, new Date())).toMatchObject({ scheduled: 1 });
    const run = await one("SELECT * FROM agent_runs WHERE task_id='tsk_a'");
    expect(run).toMatchObject({ trigger: "schedule", created_by: "owner", instruction: "每週整理進度", status: "sent" });
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toMatchObject({ instruction: "每週整理進度", task: { title: "整理 CMC 文件" } });
    const schedule = await one("SELECT * FROM agent_schedules WHERE id=?", created.body.id);
    expect(Date.parse(schedule!.next_run_at)).toBeGreaterThan(Date.now());
    expect(schedule!.last_run_at).toBeTruthy();
    // 同一輪再跑一次不會重複派工
    expect(await runAgentScheduler(env, new Date())).toMatchObject({ scheduled: 0 });
  });

  it("agent 停用後到期的排程略過，不建立派工", async () => {
    const agent = await createAgent();
    const created = await post("owner", "/api/tasks/tsk_a/agent-schedules", { agent_id: agent.body.id, instruction: "每天", frequency: "daily", time_of_day: "09:00" });
    await patch("usr_admin", `/api/agents/${agent.body.id}`, { enabled: false });
    await env.DB.prepare("UPDATE agent_schedules SET next_run_at=? WHERE id=?").bind(new Date(Date.now() - 60_000).toISOString(), created.body.id).run();
    expect(await runAgentScheduler(env, new Date())).toMatchObject({ scheduled: 0, skipped: 1 });
    expect(await one("SELECT COUNT(*) AS n FROM agent_runs")).toMatchObject({ n: 0 });
  });

  it("只有建立者、專案負責人或管理員可以停用或刪除排程；別家公司看不到", async () => {
    const agent = await createAgent();
    const created = await post("owner", "/api/tasks/tsk_a/agent-schedules", { agent_id: agent.body.id, instruction: "每月", frequency: "monthly", month_day: 5, time_of_day: "10:00" });
    expect(created.status).toBe(201);
    expect((await patch("b_admin", `/api/agent-schedules/${created.body.id}`, { enabled: false })).status).toBe(404);
    expect((await patch("peer", `/api/agent-schedules/${created.body.id}`, { enabled: false })).status).toBe(403);
    expect((await request("peer", "/api/tasks/tsk_a/agent-runs")).body.schedules[0].can_manage).toBe(false);
    expect((await patch("usr_admin", `/api/agent-schedules/${created.body.id}`, { enabled: false })).status).toBe(200);
    expect(await one("SELECT enabled FROM agent_schedules WHERE id=?", created.body.id)).toMatchObject({ enabled: 0 });
    expect((await request("owner", `/api/agent-schedules/${created.body.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await one("SELECT COUNT(*) AS n FROM agent_schedules")).toMatchObject({ n: 0 });
  });

  it("不能用看不到的專案或別專案專用的 agent 建排程", async () => {
    const secretOnly = await createAgent("usr_admin", { project_id: "prj_secret", name: "機密專用" });
    expect((await post("owner", "/api/tasks/tsk_a/agent-schedules", { agent_id: secretOnly.body.id, instruction: "x", frequency: "daily", time_of_day: "09:00" })).status).toBe(404);
    const agent = await createAgent();
    expect((await post("owner", "/api/tasks/tsk_s/agent-schedules", { agent_id: agent.body.id, instruction: "x", frequency: "daily", time_of_day: "09:00" })).status).toBe(404);
  });
});

describe("自動化規則：派工給 agent", () => {
  it("任務完成時依規則派工，指示用規則的文字，派工者記為建立規則的人", async () => {
    const agent = await createAgent();
    expect((await post("owner", "/api/projects/prj_a/rules", { name: "完成後交給 agent", trigger_type: "milestone_done", action_type: "call_agent", action_param_agent: agent.body.id })).status).toBe(422);
    const rule = await post("owner", "/api/projects/prj_a/rules", { name: "完成後交給 agent", trigger_type: "task_done", action_type: "call_agent", action_param_agent: agent.body.id, action_param_text: "請產生結案摘要" });
    expect(rule.status).toBe(201);
    expect((await patch("peer", "/api/tasks/tsk_a", { done: true })).status).toBe(200);
    const run = await one("SELECT * FROM agent_runs WHERE task_id='tsk_a'");
    expect(run).toMatchObject({ trigger: "rule", created_by: "owner", instruction: "請產生結案摘要", status: "sent" });
    expect(calls).toHaveLength(1);
  });

  it("規則只能選這個專案能用的 agent", async () => {
    const secretOnly = await createAgent("usr_admin", { project_id: "prj_secret", name: "機密專用" });
    expect((await post("owner", "/api/projects/prj_a/rules", { name: "x", trigger_type: "task_done", action_type: "call_agent", action_param_agent: secretOnly.body.id })).status).toBe(422);
    expect((await post("owner", "/api/projects/prj_a/rules", { name: "x", trigger_type: "task_done", action_type: "call_agent", action_param_agent: "nope" })).status).toBe(422);
  });

  it("agent 後來被停用：規則觸發時略過，不派工", async () => {
    const agent = await createAgent();
    await post("owner", "/api/projects/prj_a/rules", { name: "完成後交給 agent", trigger_type: "task_done", action_type: "call_agent", action_param_agent: agent.body.id });
    await patch("usr_admin", `/api/agents/${agent.body.id}`, { enabled: false });
    expect((await patch("peer", "/api/tasks/tsk_a", { done: true })).status).toBe(200);
    expect(await one("SELECT COUNT(*) AS n FROM agent_runs")).toMatchObject({ n: 0 });
  });
});

describe("AI 工具：list_agents、dispatch_agent、list_agent_runs", () => {
  const userRow = async (id: string) => {
    const row = await one("SELECT u.id,u.email,u.name,u.role,u.group_id,g.name AS group_name,g.type AS group_type,g.company_id,c.name AS company_name FROM users u JOIN groups g ON g.id=u.group_id JOIN companies c ON c.id=g.company_id WHERE u.id=?", id);
    return { ...row, must_change_password: 0 } as unknown as AuthUser;
  };
  const toolCtx = async (id: string): Promise<ToolContext> => {
    const user = await userRow(id);
    return { user, db: env.DB, baseUrl: BASE, clientName: "Claude", api: internalApi(env, undefined, user) };
  };
  const tool = (name: string) => MCP_TOOLS.find((item) => item.name === name)!;

  it("用名稱派工，記為 AI 小幫手觸發；沒有編輯權的人不能派工", async () => {
    const agent = await createAgent();
    await createAgent("usr_admin", { project_id: "prj_secret", name: "機密專用" });
    const listed = await tool("list_agents").run({ project: "A 專案" }, await toolCtx("owner")) as { agents: Array<{ name: string }> };
    expect(listed.agents.map((item) => item.name)).toEqual(["n8n 文件助手"]);
    const result = await tool("dispatch_agent").run({ task_id: "tsk_a", agent: "n8n 文件助手", instruction: "整理規格表" }, await toolCtx("owner")) as { run_id: string };
    expect(await one("SELECT trigger,created_by,status FROM agent_runs WHERE id=?", result.run_id)).toMatchObject({ trigger: "assistant", created_by: "owner", status: "sent" });
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action='mcp_dispatch_agent' AND entity_id=?", result.run_id)).toMatchObject({ n: 1 });
    const runs = await tool("list_agent_runs").run({ task_id: "tsk_a" }, await toolCtx("peer")) as { runs: Array<{ agent: string; trigger: string }> };
    expect(runs.runs[0]).toMatchObject({ agent: "n8n 文件助手", trigger: "assistant" });
    await expect(tool("dispatch_agent").run({ task_id: "tsk_a", agent: agent.body.id, instruction: "x" }, await toolCtx("intern"))).rejects.toThrow();
    await expect(tool("dispatch_agent").run({ task_id: "tsk_a", agent: "機密專用", instruction: "x" }, await toolCtx("owner"))).rejects.toThrow("沒有可用的 agent");
  });
});

describe("取件模式（mailbox）", () => {
  const createMailbox = (as = "usr_admin", extra: Record<string, unknown> = {}) => post(as, "/api/agents", { name: "Duet", delivery: "mailbox", ...extra });
  const userRow = async (id: string) => ({ ...(await one("SELECT u.id,u.email,u.name,u.role,u.group_id,g.name AS group_name,g.type AS group_type,g.company_id,c.name AS company_name FROM users u JOIN groups g ON g.id=u.group_id JOIN companies c ON c.id=g.company_id WHERE u.id=?", id)), must_change_password: 0 }) as unknown as AuthUser;
  const toolCtx = async (id: string): Promise<ToolContext> => { const user = await userRow(id); return { user, db: env.DB, baseUrl: BASE, clientName: "Claude", api: internalApi(env, undefined, user) }; };
  const tool = (name: string) => MCP_TOOLS.find((item) => item.name === name)!;

  it("建立：不用網址、沒有簽章金鑰；只能改名稱與啟用狀態", async () => {
    const created = await createMailbox();
    expect(created.status).toBe(201);
    expect(created.body.signing_secret).toBeUndefined();
    const listed = (await request("peer", "/api/agents")).body.connections.find((item: { id: string }) => item.id === created.body.id);
    expect(listed).toMatchObject({ delivery: "mailbox", endpoint: null });
    expect((await patch("usr_admin", `/api/agents/${created.body.id}`, { endpoint: "https://x.example.com/h" })).status).toBe(422);
    expect((await patch("usr_admin", `/api/agents/${created.body.id}`, { rotate_signing_secret: true })).status).toBe(422);
    expect((await patch("usr_admin", `/api/agents/${created.body.id}`, { name: "Claude Duet" })).status).toBe(200);
    expect(await one("SELECT name,delivery FROM agent_connections WHERE id=?", created.body.id)).toMatchObject({ name: "Claude Duet", delivery: "mailbox" });
  });

  it("派工放進收件匣、不呼叫外部網址；排程器不會重送", async () => {
    const agent = await createMailbox();
    const dispatched = await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: agent.body.id, instruction: "整理規格表" });
    expect(dispatched.status).toBe(202);
    expect(calls).toHaveLength(0);
    const run = await one("SELECT * FROM agent_runs WHERE id=?", dispatched.body.id);
    expect(run).toMatchObject({ status: "sent", attempts: 1 });
    expect(await one("SELECT content FROM agent_run_events WHERE run_id=? AND kind='dispatch'", dispatched.body.id)).toMatchObject({ content: expect.stringContaining("收件匣") });
    expect(await runAgentScheduler(env, new Date(Date.now() + 3_600_000))).toMatchObject({ sent: 0 });
    expect(calls).toHaveLength(0);
    expect((await request("owner", "/api/tasks/tsk_a/agent-runs")).body.runs[0]).toMatchObject({ delivery: "mailbox", status: "sent" });
  });

  it("收件匣只列有編輯權的專案；回報會更新狀態並通知派工者", async () => {
    const agent = await createMailbox();
    const { body: { id: runId } } = await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: agent.body.id, instruction: "整理規格表" });
    const inbox = await request("peer", "/api/agent-inbox?agent=Duet");
    expect(inbox.body.runs).toHaveLength(1);
    expect(inbox.body.runs[0]).toMatchObject({ run_id: runId, agent: "Duet", instruction: "整理規格表", requested_by: "負責人", task: { title: "整理 CMC 文件", description: "依 ICH M4Q" } });
    expect((await request("intern", "/api/agent-inbox")).body.runs).toHaveLength(0);
    expect((await request("b_admin", "/api/agent-inbox")).body.runs).toHaveLength(0);
    expect((await request("peer", "/api/agent-inbox?agent=別的")).body.runs).toHaveLength(0);

    expect((await post("intern", `/api/agent-runs/${runId}/report`, { kind: "progress", content: "x" })).status).toBe(404);
    expect((await post("b_admin", `/api/agent-runs/${runId}/report`, { kind: "progress", content: "x" })).status).toBe(404);
    expect((await post("peer", `/api/agent-runs/${runId}/report`, { kind: "nope", content: "x" })).status).toBe(422);
    expect((await post("peer", `/api/agent-runs/${runId}/report`, { kind: "progress", content: "處理中" })).body).toMatchObject({ status: "in_progress" });
    expect((await post("peer", `/api/agent-runs/${runId}/report`, { kind: "result", content: "## 完成" })).body).toMatchObject({ status: "done" });
    expect(await one("SELECT status,completed_at FROM agent_runs WHERE id=?", runId)).toMatchObject({ status: "done", completed_at: expect.any(String) });
    expect(await one("SELECT COUNT(*) AS n FROM notifications WHERE user_id='owner' AND type='agent_run'")).toMatchObject({ n: 1 });
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action='agent_run_report' AND entity_id=?", runId)).toMatchObject({ n: 2 });
    // 完成後不再出現在收件匣
    expect((await request("peer", "/api/agent-inbox")).body.runs).toHaveLength(0);
  });

  it("webhook 的派工不能經連接器回報；取消後回報被拒", async () => {
    const webhook = await createAgent();
    const { response } = await dispatch(webhook.body.id);
    expect((await post("owner", `/api/agent-runs/${response.body.id}/report`, { kind: "progress", content: "x" })).status).toBe(409);
    const mailbox = await createMailbox();
    const { body: { id: runId } } = await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: mailbox.body.id, instruction: "x" });
    await post("owner", `/api/agent-runs/${runId}/cancel`, {});
    expect((await post("owner", `/api/agent-runs/${runId}/report`, { kind: "progress", content: "x" })).status).toBe(409);
  });

  it("AI 工具：list_agent_inbox、report_agent_run", async () => {
    const agent = await createMailbox();
    await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: agent.body.id, instruction: "請摘要" });
    const inbox = await tool("list_agent_inbox").run({ agent: "Duet" }, await toolCtx("peer")) as { runs: Array<{ run_id: string }>; count: number };
    expect(inbox.count).toBe(1);
    const reported = await tool("report_agent_run").run({ run_id: inbox.runs[0].run_id, kind: "question", content: "要用哪一版規格？" }, await toolCtx("peer")) as { status: string };
    expect(reported.status).toBe("waiting");
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action='mcp_report_agent_run'")).toMatchObject({ n: 1 });
    await expect(tool("report_agent_run").run({ run_id: inbox.runs[0].run_id, kind: "result", content: "x" }, await toolCtx("intern"))).rejects.toThrow();
  });
});

describe("個人專用", () => {
  it("只有建立者能派工；別人看不到、規則與排程都不能用", async () => {
    // owner 是 prj_a 的負責人：建立 prj_a 專用、個人專用的 agent
    const created = await post("owner", "/api/agents", { name: "我的 Grok", endpoint: "https://hooks.example.com/grok", project_id: "prj_a", personal: true });
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect((await request("owner", "/api/agents")).body.connections.find((item: { id: string }) => item.id === id)).toMatchObject({ personal: true, is_mine: true, can_dispatch: true });
    // 同專案的其他成員看不到、不能派工
    expect((await request("peer", "/api/agents")).body.connections.find((item: { id: string }) => item.id === id)).toBeUndefined();
    expect((await request("peer", "/api/tasks/tsk_a/agent-runs")).body.agents.map((item: { id: string }) => item.id)).not.toContain(id);
    expect((await post("peer", "/api/tasks/tsk_a/agent-runs", { agent_id: id, instruction: "x" })).status).toBe(404);
    expect((await post("peer", "/api/tasks/tsk_a/agent-schedules", { agent_id: id, instruction: "x", frequency: "daily", time_of_day: "09:00" })).status).toBe(404);
    expect((await post("peer", "/api/projects/prj_a/rules", { name: "x", trigger_type: "task_done", action_type: "call_agent", action_param_agent: id })).status).toBe(422);
    // 管理員看得到（才能停用、刪除），但不能派工
    const adminView = (await request("usr_admin", "/api/agents")).body.connections.find((item: { id: string }) => item.id === id);
    expect(adminView).toMatchObject({ personal: true, is_mine: false, can_dispatch: false, can_manage: true });
    expect((await post("usr_admin", "/api/tasks/tsk_a/agent-runs", { agent_id: id, instruction: "x" })).status).toBe(404);
    // 管理員不能替建立者切換個人專用
    expect((await patch("usr_admin", `/api/agents/${id}`, { personal: false })).status).toBe(403);
    // 建立者自己可以派工
    const { response } = await dispatch(id, "owner");
    expect(response.status).toBe(202);
    expect(calls).toHaveLength(1);
  });

  it("把全公司共用的 agent 改成個人專用後，別人建的規則與排程到期時略過", async () => {
    const agent = await createAgent();
    const schedule = await post("owner", "/api/tasks/tsk_a/agent-schedules", { agent_id: agent.body.id, instruction: "x", frequency: "daily", time_of_day: "09:00" });
    await post("owner", "/api/projects/prj_a/rules", { name: "完成派工", trigger_type: "task_done", action_type: "call_agent", action_param_agent: agent.body.id });
    expect((await patch("usr_admin", `/api/agents/${agent.body.id}`, { personal: true })).status).toBe(200);
    await env.DB.prepare("UPDATE agent_schedules SET next_run_at=? WHERE id=?").bind(new Date(Date.now() - 60_000).toISOString(), schedule.body.id).run();
    expect(await runAgentScheduler(env, new Date())).toMatchObject({ scheduled: 0, skipped: 1 });
    await patch("peer", "/api/tasks/tsk_a", { done: true });
    expect(await one("SELECT COUNT(*) AS n FROM agent_runs")).toMatchObject({ n: 0 });
    expect(calls).toHaveLength(0);
  });

  it("個人專用的取件模式：收件匣與回報只有建立者能用", async () => {
    const created = await post("owner", "/api/agents", { name: "我的 Duet", delivery: "mailbox", project_id: "prj_a", personal: true });
    const { body: { id: runId } } = await post("owner", "/api/tasks/tsk_a/agent-runs", { agent_id: created.body.id, instruction: "x" });
    expect((await request("owner", "/api/agent-inbox")).body.runs).toHaveLength(1);
    expect((await request("peer", "/api/agent-inbox")).body.runs).toHaveLength(0);
    expect((await post("peer", `/api/agent-runs/${runId}/report`, { kind: "progress", content: "x" })).status).toBe(404);
    expect((await post("owner", `/api/agent-runs/${runId}/report`, { kind: "progress", content: "x" })).status).toBe(200);
  });
});
