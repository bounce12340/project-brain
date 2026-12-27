import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { internalApi } from "../worker/mcp/internal-api";
import { MCP_TOOLS, type ToolContext } from "../worker/mcp/tools";
import { runDailyReminders } from "../worker/services/cron";
import { sha256 } from "../worker/services/crypto";
import { openMilestones, recentChanges } from "../worker/services/project-overview";
import { taipeiDate } from "../worker/services/time";
import { loadActiveUser } from "../worker/services/session-user";
import { buildWeeklyBrief, sendWeeklyBriefs } from "../worker/services/weekly-brief";
import { createTestD1 } from "./helpers/d1-sqlite";
import { createMemoryKV } from "./helpers/memory-kv";

/** 專案的呈現：例行作業、階段、近 7 天的變化、每週摘要信。寄信一律攔截，不連外。 */
const BASE = "https://brain.test";
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
let env: Env;
let sessions: Record<string, string>;
let sent: Array<{ to: string; subject: string; text: string; html?: string; headers?: Record<string, string> }>;
let mailFails: string[];
let failOnce: boolean;

async function request(as: string, method: string, path: string, json?: unknown) {
  const headers = new Headers({ Cookie: sessions[as] });
  if (json !== undefined) headers.set("Content-Type", "application/json");
  if (method !== "GET") headers.set("Origin", BASE);
  const response = await worker.fetch(new Request(`${BASE}${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }), env, ctx);
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const one = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).first<Record<string, any>>();
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
const ahead = (days: number) => taipeiDate(new Date(Date.now() + days * 86_400_000));

beforeEach(async () => {
  sessions = {}; sent = []; mailFails = []; failOnce = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toContain("api.agentmail.to");
    const mail = JSON.parse(String(init?.body));
    if (failOnce) { failOnce = false; return new Response("{}", { status: 500 }); }
    if (mailFails.includes(mail.to)) return new Response("{}", { status: 500 });
    sent.push(mail);
    return Response.json({ message_id: `m${sent.length}` });
  });
  const { db } = createTestD1();
  env = { DB: db, OAUTH_KV: createMemoryKV(), APP_BASE_URL: BASE, AGENTMAIL_API_KEY: "k", AGENTMAIL_INBOX_ID: "team@agentmail.test" } as unknown as Env;
  await db.batch([
    db.prepare("DELETE FROM projects"),
    db.prepare("UPDATE users SET must_change_password=0"),
    db.prepare("INSERT INTO companies (id,name,status) VALUES ('co_b','B 公司','active')"),
    db.prepare("INSERT INTO groups (id,name,type,company_id) VALUES ('grp_b','RA/PV組','general','co_b')"),
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,group_id,must_change_password) VALUES ('ra','ra@t.test','RA','x','member','grp_general',0),('qa','qa@t.test','QA','x','member','grp_qa',0),('b_admin','b@t.test','B','x','admin','grp_b',0)"),
    db.prepare(`INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,progress_mode,created_at,last_activity_at) VALUES
      ('p_all','公開專案','','grp_general','ra','all','active',40,'auto','2026-01-01 00:00:00',datetime('now')),
      ('p_group','RA 專案','','grp_general','ra','group','active',0,'auto','2026-01-01 00:00:00','2026-01-01 00:00:00'),
      ('p_secret','機密專案','','grp_general','ra','private','active',40,'auto','2026-01-01 00:00:00',datetime('now'))`),
  ]);
  for (const id of ["usr_admin", "ra", "qa", "b_admin"]) {
    const token = `s-${id}-${Math.random()}`;
    await db.prepare("INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)").bind(await sha256(token), id, new Date(Date.now() + 86_400_000).toISOString()).run();
    sessions[id] = `sid=${token}`;
  }
});
afterEach(() => vi.unstubAllGlobals());

describe("例行作業與階段", () => {
  it("負責人可以標例行作業；只改分類不算有進展；清得掉產品；別組不能改", async () => {
    expect((await request("ra", "PATCH", "/api/projects/p_group", { routine: true, product: "Plenvu" })).status).toBe(200);
    expect(await one("SELECT routine,product,last_activity_at FROM projects WHERE id='p_group'")).toEqual({ routine: 1, product: "Plenvu", last_activity_at: "2026-01-01 00:00:00" });
    await request("ra", "PATCH", "/api/projects/p_group", { routine: false, product: "" });
    expect(await one("SELECT routine,product FROM projects WHERE id='p_group'")).toEqual({ routine: 0, product: "" });
    await request("ra", "PATCH", "/api/projects/p_group", { routine: true, status: "paused" });
    expect((await one("SELECT last_activity_at FROM projects WHERE id='p_group'"))!.last_activity_at > "2026-02").toBe(true);
    expect((await request("qa", "PATCH", "/api/projects/p_all", { routine: true })).status).toBe(403);
  });

  it("設定表單每次都送全部欄位：只有分類變了，停滯的專案仍然停滯；真的改了日期才算有動", async () => {
    const form = { product: "", site: "", start_date: "", visibility: "group", group_id: "grp_general", parent_id: "", status: "active", target_date: null, routine: false };
    for (const change of [{ product: "Plenvu" }, { routine: true }]) {
      expect((await request("ra", "PATCH", "/api/projects/p_group", { ...form, ...change })).status).toBe(200);
      expect((await one("SELECT last_activity_at FROM projects WHERE id='p_group'"))!.last_activity_at).toBe("2026-01-01 00:00:00");
    }
    await request("ra", "PATCH", "/api/projects/p_group", { ...form, target_date: "2027-05-31" });
    expect((await one("SELECT last_activity_at FROM projects WHERE id='p_group'"))!.last_activity_at > "2026-02").toBe(true);
  });

  it("子專案不留例行標記：移進母專案時清掉，直接標示會被擋", async () => {
    await env.DB.prepare("UPDATE projects SET routine=1 WHERE id='p_group'").run();
    await request("ra", "PATCH", "/api/projects/p_group", { parent_id: "p_all" });
    expect(await one("SELECT parent_id,routine FROM projects WHERE id='p_group'")).toEqual({ parent_id: "p_all", routine: 0 });
    expect((await request("ra", "PATCH", "/api/projects/p_group", { routine: true })).status).toBe(422);
  });

  it("例行作業（與它的子專案）不提醒「專案停滯」", async () => {
    await env.DB.prepare("UPDATE projects SET last_activity_at='2026-01-01 00:00:00'").run();
    await env.DB.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,parent_id,last_activity_at) VALUES ('kid','子專案','','grp_general','ra','all','active',10,'p_group','2026-01-01 00:00:00')").run();
    await env.DB.prepare("UPDATE projects SET routine=1 WHERE id='p_group'").run();
    await runDailyReminders(env);
    const stalled = (await env.DB.prepare("SELECT DISTINCT body FROM notifications WHERE title='專案停滯'").all<{ body: string }>()).results.map((row) => row.body).join();
    expect(stalled).toContain("公開專案");
    expect(stalled).not.toMatch(/RA 專案|子專案/);
  });

  it("階段隨主管摘要存；重存同一個階段不更新時間；空字串清除；不認得的 422", async () => {
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", { phase: "reviewing" })).status).toBe(200);
    await env.DB.prepare("UPDATE projects SET phase_at='2026-02-01 00:00:00' WHERE id='p_all'").run();
    await request("ra", "PUT", "/api/projects/p_all/brief", { phase: "reviewing" });
    expect(await one("SELECT phase,phase_at FROM projects WHERE id='p_all'")).toEqual({ phase: "reviewing", phase_at: "2026-02-01 00:00:00" });
    await request("ra", "PUT", "/api/projects/p_all/brief", { phase: "" });
    expect(await one("SELECT phase,phase_at FROM projects WHERE id='p_all'")).toEqual({ phase: null, phase_at: null });
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", { phase: "done" })).status).toBe(422);
    expect((await request("qa", "PUT", "/api/projects/p_all/brief", { phase: "reviewing" })).status).toBe(403);
  });

  it("還沒拆任務的專案 has_work 是 0；子專案有任務時母專案算有", async () => {
    const has = async () => Object.fromEntries((await request("ra", "GET", "/api/dashboard")).body.projects.map((item: { id: string; has_work: number }) => [item.id, item.has_work]));
    expect(await has()).toMatchObject({ p_all: 0, p_group: 0 });
    await env.DB.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,parent_id) VALUES ('kid','子','','grp_general','ra','all','active',0,'p_all')").run();
    await env.DB.prepare("INSERT INTO milestones (id,project_id,title,due_date,kind,done,position) VALUES ('ev','p_group','事件','2026-12-01','event',1,1),('m','kid','關卡','2027-01-01','milestone',0,1)").run();
    expect(await has()).toMatchObject({ p_all: 1, kid: 1, p_group: 0 });
  });

  it("連接器可以設定產品、階段與例行作業", async () => {
    const user = (await loadActiveUser(env.DB, "ra"))!;
    const toolCtx: ToolContext = { user, db: env.DB, baseUrl: BASE, clientName: "Claude", api: internalApi(env, undefined, user) };
    const run = (name: string, args: Record<string, unknown>) => MCP_TOOLS.find((item) => item.name === name)!.run(args, toolCtx) as Promise<any>;
    expect(await run("update_project_settings", { project: "p_group", phase: "submitted" })).toMatchObject({ changed: { phase: "送件" } });
    expect((await one("SELECT last_activity_at FROM projects WHERE id='p_group'"))!.last_activity_at).toBe("2026-01-01 00:00:00");
    await run("update_project_settings", { project: "p_group", product: "Salagen", routine: true });
    expect(await run("get_project", { project: "p_group" })).toMatchObject({ phase: "送件", routine: true, product: "Salagen" });
    await run("update_project_settings", { project: "p_group", phase: "", routine: false });
    expect(await one("SELECT phase,routine FROM projects WHERE id='p_group'")).toEqual({ phase: null, routine: 0 });
  });
});

describe("近 7 天的變化", () => {
  const add = (id: string, project: string, health: string | null, at: string) => env.DB.prepare("INSERT INTO progress_updates (id,project_id,author_id,content,health,created_at) VALUES (?,?,'ra','x',?,?)").bind(id, project, health, at).run();

  it("燈號真的變了才算；重複標同一個、只重新確認結論的不算", async () => {
    await add("1", "p_all", "at_risk", ago(20)); await add("2", "p_all", "at_risk", ago(9)); await add("3", "p_all", "on_track", ago(2));
    await add("4", "p_group", "on_track", ago(20)); await add("5", "p_group", "on_track", ago(1));
    await env.DB.prepare("UPDATE projects SET health='on_track',health_at=? WHERE id='p_all'").bind(ago(2)).run();
    await env.DB.prepare("UPDATE projects SET health='on_track',health_at=? WHERE id='p_group'").bind(ago(1)).run();
    expect(await recentChanges(env.DB, ["p_all", "p_group"])).toEqual([{ project_id: "p_all", kind: "health", from: "at_risk", to: "on_track" }]);
    await request("ra", "PUT", "/api/projects/p_group/brief", { headline: "一句結論" });
    expect(await recentChanges(env.DB, ["p_group"])).toEqual([{ project_id: "p_group", kind: "headline", text: "一句結論" }]);
    await env.DB.prepare("UPDATE projects SET headline_changed_at=? WHERE id='p_group'").bind(ago(30)).run();
    await request("ra", "PUT", "/api/projects/p_group/brief", { headline: "一句結論" });
    expect(await recentChanges(env.DB, ["p_group"])).toEqual([]);
  });

  it("階段、完成的里程碑、新增與封存；改已完成里程碑的標題不會又變成這週完成", async () => {
    await env.DB.prepare("INSERT INTO milestones (id,project_id,title,due_date,kind,done,done_at,position) VALUES ('new','p_all','送件','2026-12-01','milestone',0,NULL,1),('old','p_all','舊的','2026-06-01','milestone',1,'2026-06-01T00:00:00.000Z',2)").run();
    await request("ra", "PATCH", "/api/milestones/new", { done: true });
    await request("ra", "PATCH", "/api/milestones/old", { title: "改名" });
    await request("ra", "PUT", "/api/projects/p_all/brief", { phase: "submitted" });
    await request("ra", "POST", "/api/projects/p_group/archive");
    const changes = (await request("ra", "GET", "/api/dashboard")).body.changes;
    expect(changes).toEqual([{ project_id: "p_all", kind: "phase", phase: "submitted" }, { project_id: "p_group", kind: "archived" }, { project_id: "p_all", kind: "milestone", text: "送件" }]);
  });

  it("用狀態選單標成完成或封存也會列出來，改回進行中就清掉", async () => {
    const kinds = async () => (await recentChanges(env.DB, ["p_all"])).map((change) => change.kind);
    await request("ra", "PATCH", "/api/projects/p_all", { status: "done" });
    expect(await kinds()).toEqual(["completed"]);
    await env.DB.prepare("UPDATE projects SET completed_at='2026-01-01T00:00:00.000Z' WHERE id='p_all'").run();
    await request("ra", "PATCH", "/api/projects/p_all", { status: "archived" });
    expect(await kinds()).toEqual(["archived"]);
    await request("ra", "PATCH", "/api/projects/p_all", { status: "active" });
    expect(await one("SELECT archived_at,completed_at FROM projects WHERE id='p_all'")).toEqual({ archived_at: null, completed_at: null });
  });

  it("里程碑再多，每個專案最近的那一個都還在", async () => {
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO milestones (id,project_id,title,due_date,kind,done,position) SELECT 'x'||i,'p_group','舊的','2026-01-01','milestone',0,i FROM n").run();
    await env.DB.prepare("INSERT INTO milestones (id,project_id,title,due_date,kind,done,position) VALUES ('late','p_all','送件','2027-01-05','milestone',0,1)").run();
    const rows = await openMilestones(env.DB, ["p_group", "p_all"]);
    expect(rows).toHaveLength(1000);
    expect(rows.at(-1)).toEqual({ project_id: "p_all", title: "送件", due_date: "2027-01-05" });
  });

  it("看不到的專案，變化與里程碑都不會送出去", async () => {
    await env.DB.prepare("INSERT INTO milestones (id,project_id,title,due_date,kind,done,position) VALUES ('s','p_secret','機密關卡','2027-01-01','milestone',0,1),('a','p_all','公開關卡','2027-01-01','milestone',0,1)").run();
    for (const id of ["p_secret", "p_group", "p_all"]) await request("ra", "PUT", `/api/projects/${id}/brief`, { headline: `${id} 的結論` });
    const body = (await request("qa", "GET", "/api/dashboard")).body;
    expect(body.changes.map((item: { project_id: string }) => item.project_id)).toEqual(["p_all"]);
    expect(body.open_milestones.map((item: { title: string }) => item.title)).toEqual(["公開關卡"]);
    expect((await request("b_admin", "GET", "/api/dashboard")).body).toMatchObject({ changes: [], open_milestones: [] });
  });
});

describe("每週專案摘要", () => {
  const seed = async () => {
    await request("ra", "PUT", "/api/projects/p_all/brief", { headline: "時程<b>來得及</b>", decision_needed: "是否加購", health: "at_risk" });
    await request("ra", "PUT", "/api/projects/p_secret/brief", { headline: "機密結論", decision_needed: "機密決定" });
    await env.DB.prepare("UPDATE projects SET target_date=? WHERE id='p_group'").bind(ahead(5)).run();
  };

  it("內容依收件人的權限；保密專案不寫進信裡，連負責人自己的也不寫；HTML 有跳脫", async () => {
    await seed();
    const own = await buildWeeklyBrief(env, (await loadActiveUser(env.DB, "ra"))!);
    expect(own.subject).toContain("1 件待決定、2 案需注意");
    expect(own.text).toContain("是否加購"); expect(own.text).toContain("剩 5 天"); expect(own.text).toContain("RA 專案");
    expect(own.text + own.html).not.toContain("機密");
    expect(own.html).toContain("時程&#60;b&#62;來得及"); expect(own.html).not.toContain("<b>來得及");
    const other = await buildWeeklyBrief(env, (await loadActiveUser(env.DB, "qa"))!);
    expect(other.text).toContain("公開專案"); expect(other.text).not.toContain("RA 專案");
    const none = await buildWeeklyBrief(env, (await loadActiveUser(env.DB, "b_admin"))!);
    expect(none.empty).toBe(true);
    for (const part of [none.text, none.html]) expect(part).toContain("這週沒有需要你處理的事");
    // 母專案保密時，可見性沒跟著改的子專案也不寫進信裡
    await env.DB.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,parent_id,decision_needed) VALUES ('kid','盡職調查','','grp_general','ra','all','active',10,'p_secret','是否加價')").run();
    expect((await buildWeeklyBrief(env, (await loadActiveUser(env.DB, "qa"))!)).text).not.toMatch(/盡職調查|是否加價/);
  });

  it("暫停的專案日期過了不寫逾期；很久沒更新的說明原因", async () => {
    await env.DB.prepare("UPDATE projects SET status='paused',target_date='2026-06-30',health='at_risk',health_at=? WHERE id='p_all'").bind(ago(1)).run();
    await env.DB.prepare("UPDATE projects SET target_date=? WHERE id='p_group'").bind(ahead(60)).run();
    const { text } = await buildWeeklyBrief(env, (await loadActiveUser(env.DB, "ra"))!);
    expect(text).toContain("公開專案"); expect(text).not.toContain("已逾期");
    expect(text).toMatch(/RA 專案\n　目標 .*，剩 60 天；超過 21 天沒更新/);
  });

  it("預設不寄；自己開了才寄，同一天重跑不重複；一個人失敗不影響其他人；停用的不寄", async () => {
    await seed();
    const friday = Date.now();
    expect(await sendWeeklyBriefs(env, friday)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect((await request("ra", "GET", "/api/weekly-brief")).body).toEqual({ enabled: false });
    for (const id of ["ra", "qa", "b_admin"]) expect((await request(id, "PUT", "/api/weekly-brief", { enabled: true })).body).toEqual({ enabled: true });
    await env.DB.prepare("UPDATE users SET is_active=0 WHERE id='b_admin'").run();
    mailFails = ["qa@t.test"];
    expect(await sendWeeklyBriefs(env, friday)).toEqual({ sent: 1, skipped: 0, failed: 1 });
    expect(sent.map((mail) => mail.to)).toEqual(["ra@t.test"]);
    expect(await sendWeeklyBriefs(env, friday)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    // 寄信服務只失敗一次時，當場重試就會寄到
    mailFails = []; failOnce = true;
    expect(await sendWeeklyBriefs(env, friday + 3 * 86_400_000)).toEqual({ sent: 2, skipped: 0, failed: 0 });
    await env.DB.prepare("UPDATE users SET weekly_brief=0 WHERE id='qa'").run();
    expect((await sendWeeklyBriefs(env, friday + 7 * 86_400_000)).sent).toBe(1);
  });

  it("信末的連結只關每週摘要，一般通知信照舊", async () => {
    await request("ra", "PUT", "/api/weekly-brief", { enabled: true });
    await sendWeeklyBriefs(env);
    const url = sent[0].headers!["List-Unsubscribe"].slice(1, -1);
    expect(url).toContain("&list=weekly"); expect(sent[0].text).toContain(url); expect(sent[0].html).toContain(url.replace(/&/g, "&amp;"));
    const page = await worker.fetch(new Request(url), env, ctx);
    expect(await page.text()).toContain("要關閉艾爾水晶的每週專案摘要嗎");
    expect((await one("SELECT weekly_brief FROM users WHERE id='ra'"))!.weekly_brief).toBe(1);
    const before = (await one("SELECT email_notifications FROM users WHERE id='ra'"))!.email_notifications;
    expect((await worker.fetch(new Request(url, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "Content-Type": "application/x-www-form-urlencoded" } }), env, ctx)).status).toBe(200);
    expect(await one("SELECT weekly_brief,email_notifications FROM users WHERE id='ra'")).toEqual({ weekly_brief: 0, email_notifications: before });
  });

  it("寄一份給自己：只寄給登入者，一天 5 份；管理員可以替同公司的人開關", async () => {
    for (let index = 0; index < 5; index += 1) expect((await request("ra", "POST", "/api/weekly-brief/send")).body).toEqual({ ok: true, email: "ra@t.test" });
    expect((await request("ra", "POST", "/api/weekly-brief/send")).status).toBe(429);
    expect(new Set(sent.map((mail) => mail.to))).toEqual(new Set(["ra@t.test"]));
    expect((await request("usr_admin", "PATCH", "/api/admin/users/qa", { weekly_brief: true })).status).toBe(200);
    expect((await one("SELECT weekly_brief FROM users WHERE id='qa'"))!.weekly_brief).toBe(1);
    expect((await request("b_admin", "PATCH", "/api/admin/users/qa", { weekly_brief: false })).status).toBe(404);
    expect((await request("ra", "PATCH", "/api/admin/users/qa", { weekly_brief: false })).status).toBe(403);
    expect((await one("SELECT weekly_brief FROM users WHERE id='qa'"))!.weekly_brief).toBe(1);
  });
});
