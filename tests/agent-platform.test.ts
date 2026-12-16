import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { sha256 } from "../worker/services/crypto";
import { decryptSecret, deliverRun, encryptSecret, signatureHeader, validateEndpoint } from "../worker/services/agent-platform";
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
