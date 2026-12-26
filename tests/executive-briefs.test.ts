import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { internalApi } from "../worker/mcp/internal-api";
import { MCP_TOOLS, type ToolContext } from "../worker/mcp/tools";
import { runAutomationRules } from "../worker/services/automation";
import { draftPendingRegBriefs } from "../worker/services/briefs";
import { sha256 } from "../worker/services/crypto";
import type { AuthUser } from "../worker/types";
import { applyMigration, createTestD1 } from "./helpers/d1-sqlite";
import { createMemoryKV } from "./helpers/memory-kv";

/** 主管摘要：專案的一句結論、法規的白話標題與分級。AI 一律用假的 fetch，不連外。 */
const BASE = "https://brain.test";
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
let env: Env;
let sessions: Record<string, string>;
let prompts: Array<{ system: string; user: string }>;
let aiReply: () => Response;
const aiSays = (value: unknown) => () => Response.json({ choices: [{ message: { content: typeof value === "string" ? value : JSON.stringify(value) } }] });

async function request(as: string, method: string, path: string, json?: unknown) {
  const headers = new Headers({ Cookie: sessions[as] });
  if (json !== undefined) headers.set("Content-Type", "application/json");
  if (method !== "GET") headers.set("Origin", BASE);
  const response = await worker.fetch(new Request(`${BASE}${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }), env, ctx);
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const one = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).first<Record<string, any>>();
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const addReg = (id: string, extra: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { id, entry_date: day(-5), product_line: "藥品", title: `公文標題 ${id}`, key_points: "重點全文", status: "published", company_id: "co_uic", ...extra };
  const keys = Object.keys(row);
  return env.DB.prepare(`INSERT INTO reg_entries (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).bind(...Object.values(row)).run();
};

beforeEach(async () => {
  prompts = [];
  sessions = {};
  aiReply = aiSays({});
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    prompts.push({ system: body.messages[0].content, user: body.messages[1].content });
    return aiReply();
  });
  const { db } = createTestD1();
  env = { DB: db, OAUTH_KV: createMemoryKV(), APP_BASE_URL: BASE, LLM_BASE_URL: "https://llm.test/v1", LLM_MODEL: "m", LLM_API_KEY: "k" } as unknown as Env;
  await db.batch([
    db.prepare("UPDATE users SET must_change_password=0"),
    db.prepare("INSERT INTO companies (id,name,status) VALUES ('co_b','B 公司','active')"),
    db.prepare("INSERT INTO groups (id,name,type,company_id) VALUES ('grp_b','RA/PV組','general','co_b')"),
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,group_id,must_change_password) VALUES ('ra','ra@t.test','RA','x','member','grp_general',0),('qa','qa@t.test','QA','x','member','grp_qa',0),('b_admin','b@t.test','B','x','admin','grp_b',0)"),
    db.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,last_activity_at) VALUES ('p_all','公開專案','','grp_general','ra','all','active',40,'2026-01-01 00:00:00'),('p_group','RA 專案','','grp_general','ra','group','active',40,datetime('now')),('p_secret','機密專案','','grp_general','usr_admin','private','active',40,datetime('now'))"),
    db.prepare("INSERT INTO milestones (id,project_id,title,due_date,kind,done,position) VALUES ('m1','p_all','第一關','2027-01-15','milestone',0,1),('m2','p_all','第二關','2027-03-01','milestone',0,2),('m0','p_all','做完的','2026-01-01','milestone',1,0),('ev','p_all','事件','2026-12-01','event',0,3)"),
  ]);
  for (const id of ["usr_admin", "ra", "qa", "b_admin"]) {
    const token = `s-${id}-${Math.random()}`;
    await db.prepare("INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)").bind(await sha256(token), id, new Date(Date.now() + 86_400_000).toISOString()).run();
    sessions[id] = `sid=${token}`;
  }
});
afterEach(() => vi.unstubAllGlobals());

describe("專案的主管摘要", () => {
  it("有編輯權的人可以存；儀表板帶出結論、需要決定的事與最近一個未完成里程碑", async () => {
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", { headline: " 時程仍來得及，\n但文件會延後 ", decision_needed: "是否同意加購" })).status).toBe(200);
    const dashboard = (await request("qa", "GET", "/api/dashboard")).body;
    expect(dashboard.projects.find((item: { id: string }) => item.id === "p_all")).toMatchObject({ headline: "時程仍來得及， 但文件會延後", decision_needed: "是否同意加購", next_milestone: { title: "第一關", due_date: "2027-01-15" } });
    // 只改結論不算有進展：停滯的專案不能因此看起來有在動
    expect((await one("SELECT last_activity_at FROM projects WHERE id='p_all'"))!.last_activity_at).toBe("2026-01-01 00:00:00");
    expect(await one("SELECT COUNT(*) AS n FROM progress_updates WHERE project_id='p_all'")).toMatchObject({ n: 0 });
    // 空字串清除
    await request("ra", "PUT", "/api/projects/p_all/brief", { decision_needed: "" });
    expect(await one("SELECT headline,decision_needed FROM projects WHERE id='p_all'")).toMatchObject({ headline: "時程仍來得及， 但文件會延後", decision_needed: null });
  });

  it("權限與字數：別組唯讀 403、看不到的與別家公司 404、超過上限 422", async () => {
    expect((await request("qa", "PUT", "/api/projects/p_all/brief", { headline: "x" })).status).toBe(403);
    expect((await request("ra", "PUT", "/api/projects/p_secret/brief", { headline: "x" })).status).toBe(404);
    expect((await request("b_admin", "PUT", "/api/projects/p_all/brief", { headline: "x" })).status).toBe(404);
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", { headline: "字".repeat(61) })).status).toBe(422);
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", {})).status).toBe(422);
    expect((await one("SELECT headline FROM projects WHERE id='p_all'"))!.headline).toBeNull();
  });

  it("燈號跟著進度紀錄走：有變才多寫一則，重複儲存不會洗版", async () => {
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", { headline: "文件延後", health: "at_risk" })).body.health_logged).toBe(true);
    expect((await request("ra", "PUT", "/api/projects/p_all/brief", { headline: "文件延後了", health: "at_risk" })).body.health_logged).toBe(false);
    expect(await one("SELECT COUNT(*) AS n FROM progress_updates WHERE project_id='p_all'")).toMatchObject({ n: 1 });
    expect(await one("SELECT health FROM projects WHERE id='p_all'")).toMatchObject({ health: "at_risk" });
  });

  it("判斷結論過期只看有人寫的進度，不看改名、完成紀錄與百分比；待決定的事重存一次就更新確認日期", async () => {
    await env.DB.prepare("INSERT INTO progress_updates (id,project_id,author_id,content,created_at) VALUES ('u1','p_all','ra','談好報價','2026-02-01 00:00:00'),('u2','p_all','ra','✔ 完成任務「送件」','2026-03-01 00:00:00'),('u3','p_all','ra','專案進度更新為 50%','2026-03-02 00:00:00')").run();
    // 自動化規則寫的也不算，就算用的是自訂文字
    await env.DB.prepare("INSERT INTO automation_rules (id,project_id,name,trigger_type,action_type,action_param_text,created_by) VALUES ('rule','p_all','記錄','milestone_done','log_update','自訂的文字','ra')").run();
    expect(await runAutomationRules(env.DB, "ra", "p_all", [{ type: "milestone_done" } as never])).toBe(1);
    expect(await one("SELECT COUNT(*) AS n FROM progress_updates WHERE content='自訂的文字'")).toMatchObject({ n: 1 });
    const row = (await request("qa", "GET", "/api/dashboard")).body.projects.find((item: { id: string }) => item.id === "p_all");
    expect(row.last_note_at).toBe("2026-02-01 00:00:00");
    await request("ra", "PUT", "/api/projects/p_all/brief", { decision_needed: "是否加購" });
    await env.DB.prepare("UPDATE projects SET decision_at='2026-01-01 00:00:00' WHERE id='p_all'").run();
    await request("ra", "PUT", "/api/projects/p_all/brief", { headline: "只改結論" });
    expect((await one("SELECT decision_at FROM projects WHERE id='p_all'"))!.decision_at).toBe("2026-01-01 00:00:00");
    await request("ra", "PUT", "/api/projects/p_all/brief", { decision_needed: "是否加購" });
    expect((await one("SELECT decision_at FROM projects WHERE id='p_all'"))!.decision_at > "2026-01-02").toBe(true);
    await request("ra", "PUT", "/api/projects/p_all/brief", { decision_needed: "" });
    expect((await one("SELECT decision_at FROM projects WHERE id='p_all'"))!.decision_at).toBeNull();
  });

  it("AI 只起草不寫入；沒有編輯權不能起草；AI 失敗時說明白", async () => {
    aiReply = aiSays({ headline: "結".repeat(80), decision_needed: "", health: "purple" });
    const draft = await request("ra", "POST", "/api/ai/project-brief", { project_id: "p_all" });
    expect(draft.status).toBe(200);
    expect([...draft.body.headline]).toHaveLength(60);
    expect(draft.body.health).toBeNull();
    expect((await one("SELECT headline FROM projects WHERE id='p_all'"))!.headline).toBeNull();
    expect((await request("qa", "POST", "/api/ai/project-brief", { project_id: "p_all" })).status).toBe(403);
    aiReply = aiSays("不是 JSON");
    expect((await request("ra", "POST", "/api/ai/project-brief", { project_id: "p_all" })).status).toBe(503);
  });

  it("AI 連接器發進度時可以一併更新結論；字數超過時整則不寫", async () => {
    const row = await one("SELECT u.*,g.name AS group_name,g.type AS group_type,g.company_id FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id='ra'");
    const user = row as unknown as AuthUser;
    const toolCtx: ToolContext = { user, db: env.DB, baseUrl: BASE, clientName: "Claude", api: internalApi(env, undefined, user) };
    const tool = (name: string) => MCP_TOOLS.find((item) => item.name === name)!;
    await tool("add_progress_update").run({ project: "p_all", content: "細節", headline: "一切照計畫", decision_needed: "" }, toolCtx);
    expect(await tool("get_project").run({ project: "p_all" }, toolCtx)).toMatchObject({ headline: "一切照計畫" });
    await expect(tool("add_progress_update").run({ project: "p_all", content: "第二則", headline: "字".repeat(61) }, toolCtx)).rejects.toThrow("60");
    expect(await one("SELECT COUNT(*) AS n FROM progress_updates WHERE project_id='p_all'")).toMatchObject({ n: 1 });
    // 掛著的待決定事項沒提到時會帶回來，提到（或清除）就不會
    await request("ra", "PUT", "/api/projects/p_all/brief", { decision_needed: "是否加購" });
    expect(await tool("add_progress_update").run({ project: "p_all", content: "第三則" }, toolCtx)).toMatchObject({ open_decision: "是否加購" });
    expect(await tool("add_progress_update").run({ project: "p_all", content: "第四則", decision_needed: "" }, toolCtx)).not.toHaveProperty("open_decision");
    await addReg("r1");
    await expect(tool("update_regulation").run({ regulation_id: "r1", brief_title: "只給標題" }, toolCtx)).rejects.toThrow("分級");
    await tool("update_regulation").run({ regulation_id: "r1", brief_title: "規費調漲", impact_level: "action", brief_action: "更新預算" }, toolCtx);
    expect(await one("SELECT brief_title,brief_confirmed,title FROM reg_entries WHERE id='r1'")).toMatchObject({ brief_title: "規費調漲", brief_confirmed: 1, title: "公文標題 r1" });
    expect(await tool("update_regulation").run({ regulation_id: "r1", key_points: "改了內容" }, toolCtx)).toMatchObject({ note: expect.stringContaining("待確認") });
  });
});

describe("法規的主管摘要", () => {
  const brief = { brief_title: "審查費 12/1 起調漲", impact_level: "action", brief_impact: "規費變貴", brief_action: "更新預算" };

  it("確認後全公司看得到，並進入重點清單與儀表板；相關專案只列看得到的", async () => {
    await addReg("r1");
    expect((await request("usr_admin", "PUT", "/api/regwatch/r1/brief", { ...brief, project_ids: ["p_all", "p_group", "p_secret"] })).status).toBe(200);
    const key = (await request("qa", "GET", "/api/regwatch?view=key")).body;
    expect(key.entries).toHaveLength(1);
    expect(key.entries[0]).toMatchObject(brief);
    expect(key.entries[0].projects.map((item: { id: string }) => item.id)).toEqual(["p_all"]);
    expect((await request("qa", "GET", "/api/dashboard")).body.regulations).toMatchObject({ total: 1, items: [{ brief_title: brief.brief_title }] });
    // 看不到機密專案的人改相關專案時，機密專案的連結不會被清掉
    expect((await request("ra", "PUT", "/api/regwatch/r1/brief", { ...brief, project_ids: [] })).status).toBe(200);
    expect((await env.DB.prepare("SELECT project_id FROM reg_entry_projects WHERE entry_id='r1'").all()).results).toEqual([{ project_id: "p_secret" }]);
    expect((await request("ra", "PUT", "/api/regwatch/r1/brief", { ...brief, project_ids: ["p_secret"] })).status).toBe(422);
  });

  it("AI 草稿未確認前，一般成員拿不到內容，也不會出現在重點與儀表板", async () => {
    await addReg("r1", { ...brief });
    const list = (await request("qa", "GET", "/api/regwatch")).body.entries[0];
    expect(list).toMatchObject({ title: "公文標題 r1", brief_title: null, impact_level: null, brief_impact: null, brief_action: null, projects: [] });
    expect((await request("qa", "GET", "/api/regwatch?view=key")).body.entries).toEqual([]);
    expect((await request("qa", "GET", "/api/dashboard")).body.regulations.total).toBe(0);
    expect((await request("ra", "GET", "/api/regwatch?view=unbriefed")).body).toMatchObject({ unbriefed_count: 1, entries: [{ brief_title: brief.brief_title }] });
    // 一般成員要求待確認清單時，拿到的是一般清單且沒有草稿內容
    expect((await request("qa", "GET", "/api/regwatch?view=unbriefed")).body).toMatchObject({ unbriefed_count: 0, entries: [{ brief_title: null }] });
  });

  it("重點清單：需行動在前，不含僅供參考、超過一年的與草稿", async () => {
    for (const [id, extra] of [["watch", { impact_level: "watch", entry_date: day(-1) }], ["action", { entry_date: day(-60) }], ["info", { impact_level: "info" }], ["old", { entry_date: day(-500) }], ["draft", { status: "draft" }]] as const) await addReg(id, { ...brief, brief_confirmed: 1, ...extra });
    expect((await request("qa", "GET", "/api/regwatch?view=key")).body.entries.map((item: { id: string }) => item.id)).toEqual(["action", "watch"]);
  });

  it("權限與必填：非維護者 403、別家公司 404、缺標題或分級 422", async () => {
    await addReg("r1");
    expect((await request("qa", "PUT", "/api/regwatch/r1/brief", brief)).status).toBe(403);
    expect((await request("b_admin", "PUT", "/api/regwatch/r1/brief", brief)).status).toBe(404);
    expect((await request("b_admin", "POST", "/api/ai/reg-brief", { entry_id: "r1" })).status).toBe(404);
    expect((await request("ra", "PUT", "/api/regwatch/r1/brief", { ...brief, brief_title: "" })).status).toBe(422);
    expect((await request("ra", "PUT", "/api/regwatch/r1/brief", { ...brief, impact_level: "urgent" })).status).toBe(422);
  });

  it("單筆核准會一併確認摘要；批次核准不會（沒有逐則看過）", async () => {
    await addReg("one", { ...brief, status: "draft" });
    await addReg("many", { ...brief, status: "draft" });
    await env.DB.prepare("INSERT INTO reg_entry_projects VALUES ('one','p_all'),('one','p_secret')").run();
    await request("ra", "POST", "/api/regwatch/one/approve", { ...brief, project_ids: ["p_all"] });
    await request("ra", "POST", "/api/regwatch/approve-all");
    // 核准的人看不到的 AI 建議連結不會跟著變成已確認
    expect((await env.DB.prepare("SELECT project_id FROM reg_entry_projects WHERE entry_id='one'").all()).results).toEqual([{ project_id: "p_all" }]);
    expect(await one("SELECT status,brief_confirmed FROM reg_entries WHERE id='one'")).toMatchObject({ status: "published", brief_confirmed: 1 });
    expect(await one("SELECT status,brief_confirmed FROM reg_entries WHERE id='many'")).toMatchObject({ status: "published", brief_confirmed: 0 });
  });

  it("核准時畫面上沒看到的草稿不會被確認：頁面開著才起草、或被別人重寫過", async () => {
    await addReg("late", { status: "draft" });
    await addReg("changed", { ...brief, status: "draft" });
    // 只差影響或要做的事一句，也算沒看過
    for (const [id, field] of [["diff1", "brief_impact"], ["diff2", "brief_action"]]) {
      await addReg(id, { ...brief, status: "draft", brief_drafted_at: "2026-12-01 00:00:00" });
      await request("ra", "POST", `/api/regwatch/${id}/approve`, { ...brief, [field]: "畫面上的是舊的", project_ids: [] });
      expect(await one("SELECT status,brief_confirmed FROM reg_entries WHERE id=?", id)).toEqual({ status: "published", brief_confirmed: 0 });
      await env.DB.prepare("DELETE FROM reg_entries WHERE id=?").bind(id).run();
    }
    expect((await request("ra", "GET", "/api/regwatch?view=drafts")).body.entries).toHaveLength(2);
    aiReply = aiSays({ ...brief, brief_title: "沒人看過", project_ids: [] });
    await draftPendingRegBriefs(env);
    expect((await request("ra", "POST", "/api/regwatch/late/approve")).status).toBe(200);
    expect((await request("ra", "POST", "/api/regwatch/changed/approve", { ...brief, project_ids: [] })).status).toBe(200);
    expect((await env.DB.prepare("SELECT id,status,brief_title,brief_confirmed FROM reg_entries ORDER BY id").all()).results).toEqual([
      { id: "changed", status: "published", brief_title: "沒人看過", brief_confirmed: 0 }, { id: "late", status: "published", brief_title: "沒人看過", brief_confirmed: 0 }]);
    expect((await request("qa", "GET", "/api/dashboard")).body.regulations.total).toBe(0);
    expect((await request("ra", "GET", "/api/regwatch?view=unbriefed")).body.unbriefed_count).toBe(2);
  });

  it("AI 重寫只回傳看得到的專案，直接存檔不會被擋；第一次確認會清掉沒看到的建議連結", async () => {
    await env.DB.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,product) VALUES ('p_qa','稽核改善案','','grp_qa','qa','group','active',10,'QX-778')").run();
    await addReg("r1");
    aiReply = aiSays({ ...brief, project_ids: ["p_all", "p_qa"] });
    const draft = (await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "r1" })).body;
    expect(draft.project_ids).toEqual(["p_all"]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM reg_entry_projects").all()).results).toEqual([{ n: 2 }]);
    expect((await request("ra", "PUT", "/api/regwatch/r1/brief", draft)).status).toBe(200);
    expect((await env.DB.prepare("SELECT project_id FROM reg_entry_projects").all()).results).toEqual([{ project_id: "p_all" }]);
  });

  it("只有某一組看得到的專案名稱與產品不會出現在全公司看得到的文字裡", async () => {
    await env.DB.prepare("INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress,product) VALUES ('p_qa','稽核改善案','','grp_qa','qa','group','active',10,'QX-778')").run();
    await addReg("r1");
    aiReply = aiSays({ ...brief, brief_impact: "會影響稽核改善案", brief_action: "更新 qx-778 文件", project_ids: ["p_qa"] });
    expect((await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "r1" })).body).toMatchObject({ brief_title: brief.brief_title, brief_impact: null, brief_action: null });
    aiReply = aiSays({ ...brief, brief_title: "稽核改善案要改" });
    expect((await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "r1" })).status).toBe(503);
    // 公告原文本來就有的字、以及全公司都看得到的專案可以寫
    await addReg("r2", { key_points: "QX-778 納入管制" });
    aiReply = aiSays({ ...brief, brief_impact: "QX-778 納入管制，公開專案要處理" });
    expect((await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "r2" })).body.brief_impact).toContain("QX-778");
    // 公開專案也有的產品、產品線這種一般用語不擋；名稱裡多一個空白也擋得住
    await env.DB.prepare("UPDATE projects SET product='Salagen' WHERE id IN ('p_all','p_group')").run();
    await env.DB.prepare("UPDATE projects SET product='醫療器材',name='Zeta  展延案' WHERE id='p_qa'").run();
    await addReg("r3", { product_line: "醫療器材" });
    aiReply = aiSays({ ...brief, brief_title: "醫療器材審查費調漲", brief_impact: "影響 Zeta 展延案", brief_action: "更新 Salagen 仿單" });
    expect((await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "r3" })).body).toMatchObject({ brief_title: "醫療器材審查費調漲", brief_impact: null, brief_action: "更新 Salagen 仿單" });
  });

  it("正式公告不會被標成草案；預告的保留", async () => {
    await addReg("final", { title: "公告修正「生物相似性藥品查驗登記基準」" });
    await addReg("draft", { title: "預告修正「藥品查驗登記審查準則」草案" });
    aiReply = aiSays({ ...brief, brief_title: "查驗登記基準修正（草案）" });
    expect((await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "final" })).body.brief_title).toBe("查驗登記基準修正");
    expect((await request("ra", "POST", "/api/ai/reg-brief", { entry_id: "draft" })).body.brief_title).toBe("查驗登記基準修正（草案）");
  });

  it("起草期間有人自己確認了，文字和連結都以人寫的為準", async () => {
    await addReg("r1");
    aiReply = aiSays({ ...brief, brief_title: "AI 標題", project_ids: ["p_group"] });
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => { await request("ra", "PUT", "/api/regwatch/r1/brief", { ...brief, project_ids: ["p_all"] }); return original(url, init); });
    await draftPendingRegBriefs(env);
    expect(await one("SELECT brief_title,brief_confirmed FROM reg_entries WHERE id='r1'")).toMatchObject({ brief_title: brief.brief_title, brief_confirmed: 1 });
    expect((await env.DB.prepare("SELECT project_id FROM reg_entry_projects").all()).results).toEqual([{ project_id: "p_all" }]);
  });

  it("原文改過之後：確認過的照常顯示但標成待確認，存檔後清掉；AI 草稿重新起草；沒改到內容的不受影響", async () => {
    await addReg("ok", { ...brief, brief_confirmed: 1 });
    await addReg("ai", { ...brief, brief_drafted_at: "2026-12-01 00:00:00", brief_attempted_at: "2026-12-01 00:00:00" });
    expect((await request("ra", "PATCH", "/api/regwatch/ok", { category: "規費", title: "公文標題 ok" })).body.brief_stale).toBeUndefined();
    expect((await request("ra", "PATCH", "/api/regwatch/ok", { key_points: "改成 3/1 施行" })).body.brief_stale).toBe(true);
    await request("ra", "PATCH", "/api/regwatch/ai", { title: "新標題" });
    expect((await request("qa", "GET", "/api/regwatch?view=key")).body.entries[0]).toMatchObject({ id: "ok", brief_title: brief.brief_title, brief_stale_at: expect.any(String) });
    expect((await request("ra", "GET", "/api/regwatch?view=unbriefed")).body.unbriefed_count).toBe(2);
    expect(await one("SELECT brief_drafted_at,brief_attempted_at FROM reg_entries WHERE id='ai'")).toEqual({ brief_drafted_at: null, brief_attempted_at: null });
    await request("ra", "PUT", "/api/regwatch/ok/brief", brief);
    expect((await one("SELECT brief_stale_at FROM reg_entries WHERE id='ok'"))!.brief_stale_at).toBeNull();
  });

  it("草稿改了原文後馬上核准，不會把舊原文的摘要當成已確認；起草期間改過原文的，下一輪用新原文重寫", async () => {
    await addReg("d", { ...brief, status: "draft", brief_drafted_at: "2026-12-01 00:00:00" });
    await request("ra", "PATCH", "/api/regwatch/d", { key_points: "改為 3/1 起調漲" });
    expect((await request("ra", "GET", "/api/regwatch?view=drafts")).body.entries[0].brief_title).toBeNull();
    await request("ra", "POST", "/api/regwatch/d/approve", { ...brief, project_ids: [] });
    expect(await one("SELECT brief_title,brief_confirmed FROM reg_entries WHERE id='d'")).toEqual({ brief_title: null, brief_confirmed: 0 });
    aiReply = aiSays({ ...brief, brief_title: "舊原文的摘要" });
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => { await request("ra", "PATCH", "/api/regwatch/d", { key_points: "再改成 5/1" }); return original(url, init); });
    expect((await draftPendingRegBriefs(env)).drafted).toBe(0);
    expect(await one("SELECT brief_title,brief_drafted_at FROM reg_entries WHERE id='d'")).toEqual({ brief_title: null, brief_drafted_at: null });
    vi.stubGlobal("fetch", original);
    expect((await draftPendingRegBriefs(env)).drafted).toBe(1);
    expect(prompts.at(-1)!.user).toContain("再改成 5/1");
  });

  it("重點清單告訴每個人還有幾則沒整理；儀表板的總數是全部，只帶最新 3 則", async () => {
    for (let index = 0; index < 25; index += 1) await addReg(`a${index}`, { ...brief, brief_confirmed: 1 });
    await addReg("todo"); await addReg("old", { entry_date: day(-500) });
    expect((await request("qa", "GET", "/api/regwatch?view=key")).body).toMatchObject({ total: 25, unorganized_count: 1, unbriefed_count: 0 });
    const { regulations } = (await request("qa", "GET", "/api/dashboard")).body;
    expect([regulations.total, regulations.items.length]).toEqual([25, 3]);
  });

  it("排程起草：存成待確認、不把機密專案交給 AI、不採用不存在的專案、不覆蓋已確認的", async () => {
    await addReg("new");
    await addReg("confirmed", { ...brief, brief_title: "人工確認的", brief_confirmed: 1 });
    await addReg("ancient", { entry_date: day(-500) });
    aiReply = aiSays({ ...brief, brief_title: "AI 標題", project_ids: ["p_all", "p_secret", "nope"] });
    expect(await draftPendingRegBriefs(env)).toEqual({ drafted: 1, failed: false });
    expect(prompts).toHaveLength(1);
    expect(prompts[0].user).toContain("公開專案");
    expect(prompts[0].user).not.toContain("機密專案");
    expect(await one("SELECT brief_title,brief_confirmed FROM reg_entries WHERE id='new'")).toMatchObject({ brief_title: "AI 標題", brief_confirmed: 0 });
    expect((await env.DB.prepare("SELECT project_id FROM reg_entry_projects").all()).results).toEqual([{ project_id: "p_all" }]);
    expect((await one("SELECT brief_title FROM reg_entries WHERE id='confirmed'"))!.brief_title).toBe("人工確認的");
    expect(await draftPendingRegBriefs(env)).toEqual({ drafted: 0, failed: false });
  });

  it("AI 格式不對只略過那一則、不重試；AI 連不上就停下來，下一輪再試", async () => {
    await addReg("r1");
    aiReply = aiSays({ brief_title: "少了分級" });
    expect(await draftPendingRegBriefs(env)).toEqual({ drafted: 0, failed: true });
    prompts = [];
    await draftPendingRegBriefs(env);
    expect(prompts).toHaveLength(0);
    await addReg("r2"); await addReg("r3");
    aiReply = () => new Response("bad", { status: 400 });
    await draftPendingRegBriefs(env);
    expect(await one("SELECT COUNT(*) AS n FROM reg_entries WHERE id IN ('r2','r3') AND brief_drafted_at IS NULL")).toMatchObject({ n: 2 });
  });

  it("AI 每次都拒絕的那一則不會擋住其他則", async () => {
    await addReg("bad", { entry_date: day(0) });
    await addReg("r1"); await addReg("r2");
    aiReply = () => prompts.at(-1)!.user.includes("公文標題 bad") ? new Response("bad", { status: 400 }) : aiSays(brief)();
    expect((await draftPendingRegBriefs(env)).drafted).toBe(0);
    expect(await draftPendingRegBriefs(env)).toEqual({ drafted: 2, failed: false });
    prompts = [];
    await draftPendingRegBriefs(env);
    expect(prompts).toHaveLength(0);
    // 隔幾小時再試一次
    await env.DB.prepare("UPDATE reg_entries SET brief_attempted_at=datetime('now','-4 hours') WHERE id='bad'").run();
    await draftPendingRegBriefs(env);
    expect(prompts.length).toBeGreaterThan(0);
  });
});

describe("migration 0042", () => {
  it("只讓還沒確認的 AI 草稿重新起草，內容與已確認的都不動", async () => {
    await addReg("ai", { ...{ brief_title: "舊草稿", impact_level: "watch" }, brief_drafted_at: "2026-12-26 02:30:00", brief_attempted_at: "2026-12-26 02:30:00" });
    await addReg("ok", { brief_title: "確認過", impact_level: "action", brief_confirmed: 1, brief_drafted_at: "2026-12-26 02:30:00" });
    await env.DB.prepare(readFileSync(new URL("../migrations/0042_redraft_reg_briefs.sql", import.meta.url), "utf8").replace(/^--.*$/gm, "")).run();
    expect((await env.DB.prepare("SELECT id,brief_title,brief_drafted_at FROM reg_entries ORDER BY id").all()).results).toEqual([
      { id: "ai", brief_title: "舊草稿", brief_drafted_at: null }, { id: "ok", brief_title: "確認過", brief_drafted_at: "2026-12-26 02:30:00" }]);
  });
});

describe("migration 0041", () => {
  it("既有專案、法規與附件原樣保留；刪除法規或專案時相關連結一起刪", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    const apply = (names: string[]) => { for (const file of names) applyMigration(raw, file, readFileSync(new URL(file, dir), "utf8")); };
    apply(files.filter((name) => name < "0041"));
    raw.exec(`INSERT INTO projects (id,name,description,group_id,owner_id,visibility,status,progress) VALUES ('p1','P','','grp_general','usr_admin','group','active',0);
      INSERT INTO reg_entries (id,company_id,entry_date,product_line,title,key_points,status,source) VALUES ('r1','co_uic','2026-12-01','藥品','標題','重點','published','manual'),('r2','co_uic','2026-12-02','藥品','標題二','重點','published','manual');`);
    apply(files.filter((name) => name >= "0041"));
    expect(raw.prepare("SELECT title,key_points,brief_title,brief_confirmed FROM reg_entries WHERE id='r1'").get()).toEqual({ title: "標題", key_points: "重點", brief_title: null, brief_confirmed: 0 });
    expect(() => raw.exec("UPDATE reg_entries SET impact_level='urgent' WHERE id='r1'")).toThrow();
    raw.exec("INSERT INTO reg_entry_projects VALUES ('r1','p1'),('r2','p1'); DELETE FROM reg_entries WHERE id='r1';");
    expect(raw.prepare("SELECT COUNT(*) AS n FROM reg_entry_projects").get()).toEqual({ n: 1 });
    raw.exec("DELETE FROM projects WHERE id='p1'");
    expect(raw.prepare("SELECT COUNT(*) AS n FROM reg_entry_projects").get()).toEqual({ n: 0 });
  });
});
