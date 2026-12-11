import { beforeEach, describe, expect, it } from "vitest";
import worker from "../worker/index";
import { sha256 } from "../worker/services/crypto";
import { createTestD1 } from "./helpers/d1-sqlite";
import { createMemoryKV } from "./helpers/memory-kv";

/** 既有法規動態補上附件／移除附件：權限同編輯（RA/PV 組與管理員、限自己公司），檔案格式與大小受限。 */

const BASE = "https://brain.test";
let env: Env;
let stored: Map<string, Uint8Array>;
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
const sessions: Record<string, string> = {};

function memoryR2() {
  return {
    put: async (key: string, value: Blob | ArrayBuffer | ReadableStream) => {
      const bytes = value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(await new Response(value).arrayBuffer());
      stored.set(key, bytes);
    },
    get: async (key: string) => stored.has(key) ? { body: new Blob([stored.get(key)!]).stream(), size: stored.get(key)!.byteLength, httpEtag: "\"e\"" } : null,
    delete: async (key: string) => { stored.delete(key); },
  };
}

async function request(as: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cookie", sessions[as]);
  if (init.method && init.method !== "GET") headers.set("Origin", BASE);
  const response = await worker.fetch(new Request(`${BASE}${path}`, { ...init, headers }), env, ctx);
  return { status: response.status, body: await response.clone().json().catch(() => null) as any, response };
}
const pdf = (name: string, size = 100) => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, ...new Array(Math.max(0, size - 5)).fill(0x20)])], name, { type: "application/pdf" });
const upload = (as: string, entryId: string, files: File[]) => {
  const form = new FormData();
  for (const file of files) form.append("files", file);
  return request(as, `/api/regwatch/${entryId}/files`, { method: "POST", body: form });
};
const one = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).first<Record<string, any>>();

beforeEach(async () => {
  stored = new Map();
  const { db } = createTestD1();
  env = { DB: db, OAUTH_KV: createMemoryKV(), FILES: memoryR2(), APP_BASE_URL: BASE } as unknown as Env;
  await db.batch([
    db.prepare("UPDATE users SET must_change_password=0"),
    db.prepare("INSERT INTO companies (id,name,status) VALUES ('co_b','B 公司','active')"),
    db.prepare("INSERT INTO groups (id,name,type,company_id) VALUES ('grp_b','RA/PV組','general','co_b')"),
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,group_id,must_change_password) VALUES ('ra','ra@t.test','RA','x','member','grp_general',0),('bd','bd@t.test','BD','x','member','grp_bd',0),('b_ra','b@t.test','B RA','x','member','grp_b',0)"),
    db.prepare("INSERT INTO reg_entries (id,entry_date,entry_type,product_line,title,status,company_id,created_by) VALUES ('reg_1','2026-12-01','announcement','藥品','公告修正「生物相似性藥品查驗登記基準」','published','co_uic','ra')"),
  ]);
  for (const id of ["ra", "bd", "b_ra"]) {
    const token = `session-${id}-${Math.random()}`;
    await db.prepare("INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)").bind(await sha256(token), id, new Date(Date.now() + 86_400_000).toISOString()).run();
    sessions[id] = `sid=${token}`;
  }
});

describe("法規動態附件", () => {
  it("RA/PV 可上傳 PDF 與 TXT；清單、下載都看得到；留稽核", async () => {
    const response = await upload("ra", "reg_1", [pdf("公文首頁.pdf"), new File(["純文字重點"], "notes.txt", { type: "text/plain" })]);
    expect(response.status).toBe(201);
    expect(response.body.files.map((file: { filename: string }) => file.filename)).toEqual(["公文首頁.pdf", "notes.txt"]);
    const list = await request("bd", "/api/regwatch?view=published");
    const entry = list.body.entries.find((row: { id: string }) => row.id === "reg_1");
    expect(entry.files.map((file: { filename: string; position: number }) => [file.filename, file.position])).toEqual([["公文首頁.pdf", 0], ["notes.txt", 1]]);
    const download = await request("bd", `/api/files/${response.body.files[0].id}/download`);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.response.arrayBuffer()).slice(0, 5)).toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]));
    expect(await one("SELECT summary FROM audit_log WHERE action='regwatch_file_upload'")).toEqual({ summary: "法規動態「公告修正「生物相似性藥品查驗登記基準」」上傳附件：公文首頁.pdf、notes.txt" });
    // 再上傳一次，順序接在後面。
    await upload("ra", "reg_1", [pdf("全文.pdf")]);
    expect(await one("SELECT position FROM reg_entry_files rf JOIN files f ON f.id=rf.file_id WHERE f.filename='全文.pdf'")).toEqual({ position: 2 });
  });

  it("權限：非 RA/PV 組 403；別家公司的條目 404；都不會留下檔案", async () => {
    expect((await upload("bd", "reg_1", [pdf("a.pdf")])).status).toBe(403);
    expect((await upload("b_ra", "reg_1", [pdf("a.pdf")])).status).toBe(404);
    expect((await upload("ra", "reg_nope", [pdf("a.pdf")])).status).toBe(404);
    expect(stored.size).toBe(0);
    expect(await one("SELECT COUNT(*) AS n FROM files")).toEqual({ n: 0 });
  });

  it("格式與大小：只收 PDF／TXT、內容須符合副檔名、單檔 10 MB、一次 5 個、每筆最多 10 個", async () => {
    expect((await upload("ra", "reg_1", [new File(["x"], "a.docx")])).body.error).toBe("附件須為 .pdf 或 .txt");
    expect((await upload("ra", "reg_1", [new File(["<html>not a pdf</html>"], "fake.pdf", { type: "application/pdf" })])).body.error).toContain("內容與副檔名不符");
    expect((await upload("ra", "reg_1", [new File([new Uint8Array([0xff, 0xfe, 0x00, 0xd8])], "bin.txt")])).body.error).toContain("內容與副檔名不符");
    expect((await upload("ra", "reg_1", [pdf("big.pdf", 10 * 1024 * 1024 + 1)])).body.error).toBe("單一檔案不可超過 10 MB");
    expect((await upload("ra", "reg_1", Array.from({ length: 6 }, (_, index) => pdf(`${index}.pdf`)))).body.error).toBe("一次最多上傳 5 個檔案");
    expect((await upload("ra", "reg_1", [])).status).toBe(422);
    expect(stored.size).toBe(0);
    expect((await upload("ra", "reg_1", Array.from({ length: 5 }, (_, index) => pdf(`a${index}.pdf`)))).status).toBe(201);
    expect((await upload("ra", "reg_1", Array.from({ length: 5 }, (_, index) => pdf(`b${index}.pdf`)))).status).toBe(201);
    expect((await upload("ra", "reg_1", [pdf("c.pdf")])).body.error).toBe("每筆法規動態最多 10 個附件");
  });

  it("移除附件：解除關聯並刪掉不再被使用的檔案；權限同上傳；別筆的附件刪不到", async () => {
    const { body } = await upload("ra", "reg_1", [pdf("公文首頁.pdf")]);
    const fileId = body.files[0].id;
    await env.DB.prepare("INSERT INTO reg_entries (id,entry_date,entry_type,product_line,title,status,company_id) VALUES ('reg_2','2026-12-02','announcement','藥品','另一則','published','co_uic')").run();
    expect((await request("ra", `/api/regwatch/reg_2/files/${fileId}`, { method: "DELETE" })).status).toBe(404);
    expect((await request("bd", `/api/regwatch/reg_1/files/${fileId}`, { method: "DELETE" })).status).toBe(403);
    expect((await request("b_ra", `/api/regwatch/reg_1/files/${fileId}`, { method: "DELETE" })).status).toBe(404);
    const removed = await request("ra", `/api/regwatch/reg_1/files/${fileId}`, { method: "DELETE" });
    expect(removed.body).toEqual({ ok: true, deleted_file: true });
    expect(await one("SELECT COUNT(*) AS n FROM files")).toEqual({ n: 0 });
    expect(await one("SELECT COUNT(*) AS n FROM reg_entry_files")).toEqual({ n: 0 });
    expect(stored.size).toBe(0);
    expect(await one("SELECT summary FROM audit_log WHERE action='regwatch_file_delete'")).toEqual({ summary: "法規動態「公告修正「生物相似性藥品查驗登記基準」」移除附件：公文首頁.pdf" });
  });

  it("同一份檔案掛在兩筆時，移除其中一筆只解除關聯，不刪檔案；舊式 file_id 附件也能移除", async () => {
    const { body } = await upload("ra", "reg_1", [pdf("共用.pdf")]);
    const fileId = body.files[0].id;
    await env.DB.prepare("INSERT INTO reg_entries (id,entry_date,entry_type,product_line,title,status,company_id,file_id) VALUES ('reg_2','2026-12-02','announcement','藥品','另一則','published','co_uic',?)").bind(fileId).run();
    expect((await request("ra", `/api/regwatch/reg_1/files/${fileId}`, { method: "DELETE" })).body).toEqual({ ok: true, deleted_file: false });
    expect(stored.size).toBe(1);
    expect((await request("bd", `/api/files/${fileId}/download`)).status).toBe(200);
    expect((await request("ra", `/api/regwatch/reg_2/files/${fileId}`, { method: "DELETE" })).body).toEqual({ ok: true, deleted_file: true });
    expect(await one("SELECT file_id FROM reg_entries WHERE id='reg_2'")).toEqual({ file_id: null });
    expect(stored.size).toBe(0);
  });
});
