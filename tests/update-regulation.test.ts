import { beforeEach, describe, expect, it } from "vitest";
import type { AuthUser } from "../worker/types";
import { internalApi } from "../worker/mcp/internal-api";
import { MCP_TOOLS, type ToolContext } from "../worker/mcp/tools";
import { describeAction } from "../worker/services/ai-agent";
import { createTestD1 } from "./helpers/d1-sqlite";

/** update_regulation：AI 連接器修改既有法規動態，權限與網站編輯相同（RA/PV 組與管理員、只限自己公司）。 */

let db: D1Database;
const person = (id: string, group: string, company = "co_uic") => ({ id, email: `${id}@example.com`, name: id, role: "member", group_id: group, group_name: group, group_type: "general", must_change_password: 0, company_id: company, company_name: company, is_system_admin: 0 }) as AuthUser;
const ra = person("ra", "grp_general"); // RA/PV 組
const bd = person("bd", "grp_bd");
const otherRa = person("other_ra", "grp_b", "co_b");
const ctx = (user: AuthUser): ToolContext => ({ user, db, baseUrl: "https://projects.example", clientName: "Claude", api: internalApi({ DB: db, APP_BASE_URL: "https://projects.example" } as unknown as Env, undefined, user) });
const tool = (name: string) => MCP_TOOLS.find((item) => item.name === name)!;
const run = (args: Record<string, unknown>, user = ra) => tool("update_regulation").run(args, ctx(user)) as Promise<Record<string, any>>;
const entry = (id: string) => db.prepare("SELECT title,entry_date,product_line,category,key_points,link,status,company_id FROM reg_entries WHERE id=?").bind(id).first<Record<string, unknown>>();

let publishedId: string;

beforeEach(async () => {
  ({ db } = createTestD1());
  await db.prepare("INSERT INTO companies (id,name,status) VALUES ('co_b','B 公司','active')").run();
  await db.prepare("INSERT INTO groups (id,name,type,company_id) VALUES ('grp_b','RA/PV組','general','co_b')").run();
  for (const user of [ra, bd, otherRa]) await db.prepare("INSERT INTO users (id,email,name,password_hash,role,group_id,must_change_password) VALUES (?,?,?,?,?,?,0)").bind(user.id, user.email, user.name, "x", user.role, user.group_id).run();
  publishedId = (await ctx(ra).api.send<{ id: string }>("POST", "/api/regwatch", { title: "公告修正「生物相似性藥品查驗登記基準」", entry_date: "2026-12-01", product_line: "藥品", category: "指引", key_points: "- 舊重點", link: "https://www.fda.gov.tw/old" })).id;
});

describe("update_regulation", () => {
  it("只改傳入的欄位；長篇 Markdown 重點（超過舊的 5,000 字上限）整份取代；已發布維持已發布；留稽核", async () => {
    const keyPoints = `## 一、核心邏輯\n\n| 產品 | 重點 |\n|---|---|\n| 單株抗體 | 90% CI 0.8–1.25 |\n\n${"- 條列內容\n".repeat(900)}`;
    expect([...keyPoints].length).toBeGreaterThan(5_000);
    const result = await run({ regulation_id: publishedId, key_points: keyPoints });
    expect(result).toMatchObject({ ok: true, id: publishedId, title: "公告修正「生物相似性藥品查驗登記基準」", status: "已發布", changed: ["key_points"], url: "https://projects.example/regwatch" });
    expect(await entry(publishedId)).toEqual({ title: "公告修正「生物相似性藥品查驗登記基準」", entry_date: "2026-12-01", product_line: "藥品", category: "指引", key_points: keyPoints.trim(), link: "https://www.fda.gov.tw/old", status: "published", company_id: "co_uic" });
    expect(await db.prepare("SELECT summary FROM audit_log WHERE action='mcp_update_regulation' AND entity_id=?").bind(publishedId).first()).toEqual({ summary: "經 AI 連接器（Claude）修改法規動態「公告修正「生物相似性藥品查驗登記基準」」（key_points）" });
  });

  it("可改標題、日期、分類；空字串清除分類與連結；草稿維持草稿", async () => {
    await run({ regulation_id: publishedId, title: "新標題", entry_date: "2026-12-02", category: "", link: "" });
    expect(await entry(publishedId)).toMatchObject({ title: "新標題", entry_date: "2026-12-02", category: null, link: null, key_points: "- 舊重點" });
    const draft = await tool("create_regulation").run({ title: "草稿", entry_date: "2026-12-03", product_line: "藥品" }, ctx(ra)) as { id: string };
    expect(await run({ regulation_id: draft.id, key_points: "- 補上重點" })).toMatchObject({ status: "待審草稿", url: "https://projects.example/regwatch?view=drafts" });
    expect(await entry(draft.id)).toMatchObject({ status: "draft", key_points: "- 補上重點" });
  });

  it("權限與網站一致：非 RA/PV 組不能改；別家公司的條目當作不存在", async () => {
    await expect(run({ regulation_id: publishedId, key_points: "x" }, bd)).rejects.toThrow("僅 RA/PV 組成員與管理員");
    await expect(run({ regulation_id: publishedId, key_points: "x" }, otherRa)).rejects.toThrow("找不到法規動態");
    await expect(run({ regulation_id: "reg_nope", key_points: "x" })).rejects.toThrow("找不到法規動態");
    expect(await entry(publishedId)).toMatchObject({ key_points: "- 舊重點" });
  });

  it("欄位檢查：沒有欄位、javascript: 連結、重點超過 20,000 字、日期不合法、同日期同標題", async () => {
    await expect(run({ regulation_id: publishedId })).rejects.toThrow("沒有要修改的欄位");
    await expect(run({ regulation_id: publishedId, link: "javascript:alert(1)" })).rejects.toThrow("http");
    await expect(run({ regulation_id: publishedId, key_points: "字".repeat(20_001) })).rejects.toThrow("20,000");
    await expect(run({ regulation_id: publishedId, entry_date: "2026-02-30" })).rejects.toThrow();
    await ctx(ra).api.send("POST", "/api/regwatch", { title: "另一則", entry_date: "2026-12-01", product_line: "藥品" });
    await expect(run({ regulation_id: publishedId, title: "另一則" })).rejects.toThrow("相同日期與標題已存在");
    expect(await entry(publishedId)).toMatchObject({ title: "公告修正「生物相似性藥品查驗登記基準」", key_points: "- 舊重點", link: "https://www.fda.gov.tw/old" });
  });

  it("網站新增也套用 20,000 字上限", async () => {
    await expect(ctx(ra).api.send("POST", "/api/regwatch", { title: "超長", entry_date: "2026-12-04", product_line: "藥品", key_points: "字".repeat(20_001) })).rejects.toThrow("20,000");
  });

  it("宣告為會修改既有資料的寫入工具；create_regulation 的重點上限也放寬到 20,000 字", () => {
    const update = tool("update_regulation");
    expect(update.write).toBe(true);
    expect(update.inputSchema.required).toEqual(["regulation_id"]);
    expect((tool("create_regulation").inputSchema.properties as Record<string, { maxLength?: number }>).key_points.maxLength).toBe(20_000);
  });

  it("站內 AI 小幫手的確認卡：顯示法規名稱與完整重點，不截斷", async () => {
    const keyPoints = `## 重點\n${"- 很長的條列\n".repeat(600)}`;
    const lines = await describeAction(ctx(ra), "update_regulation", { regulation_id: publishedId, key_points: keyPoints }, "zh");
    expect(lines[0]).toBe("法規動態：公告修正「生物相似性藥品查驗登記基準」（2026-12-01）");
    expect(lines[1]).toBe(`重點：${keyPoints}`);
    await expect(describeAction(ctx(otherRa), "update_regulation", { regulation_id: publishedId, key_points: "x" }, "zh")).rejects.toThrow("找不到法規動態");
  });
});
