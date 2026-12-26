import { extractText, getDocumentProxy } from "unpdf";
import { Hono } from "hono";
import type { AppContext } from "../types";
import { createId, writeAudit } from "../services/db";
import { r2FileStore } from "../services/filestore";
import { isIsoDate } from "../services/importer";
import { canManageRegwatch, parseRegwatchDraftBatchInput, processRegwatchDraftBatch } from "../services/regwatch";
import { dropUnreviewedLinks } from "../services/briefs";
import { fetchTfdaDrafts } from "../services/tfda";
import { chargeOrQuotaResponse } from "../services/ai-tenant";
import { safeHttpUrl } from "../services/http";
import {
  REGWATCH_PRODUCT_LINES,
  combineRegwatchFileTexts,
  ensurePdfText,
  ensureRegwatchTextLimit,
  extractRegwatchEntries,
  markRegwatchDuplicates,
  normalizeRegwatchExtractMode,
  type RegwatchExtractMode,
  type RegwatchExtractedEntry,
} from "../services/regwatch-ai";

export const v7Routes = new Hono<AppContext>();

const maxFileBytes = 10 * 1024 * 1024;
const maxTotalFileBytes = 25 * 1024 * 1024;
const maxFiles = 5;
const productLines = new Set<string>(REGWATCH_PRODUCT_LINES);

interface ExtractInput {
  text: string;
  sourceLink: string | null;
  files: File[];
  mode: RegwatchExtractMode;
}

function safeFilename(name: string): string {
  return name.replace(/[\\/]/g, "_").trim() || "regwatch-source";
}

async function readExtractInput(request: Request): Promise<ExtractInput> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const files = [...form.getAll("files"), ...form.getAll("file")]
      .filter((value): value is File => value instanceof File && value.size > 0);
    const pastedText = typeof form.get("text") === "string" ? String(form.get("text")) : "";
    const sourceLink = safeHttpUrl(form.get("source_link"));
    const mode = normalizeRegwatchExtractMode(form.get("mode"));
    if (files.length && pastedText.trim()) throw new Error("MULTIPLE_INPUTS");
    if (!files.length) return { text: pastedText, sourceLink, files: [], mode };
    validateSourceFiles(files);
    const texts: Array<{ name: string; text: string }> = [];
    for (const file of files) {
      const extension = file.name.toLocaleLowerCase().endsWith(".pdf") ? "pdf" : "txt";
      if (extension === "txt") {
        texts.push({ name: safeFilename(file.name), text: await file.text() });
        continue;
      }
      try {
        const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()));
        const result = await extractText(pdf, { mergePages: false });
        texts.push({ name: safeFilename(file.name), text: ensurePdfText(result.text.join("\f")) });
      } catch (error) {
        if (error instanceof Error && error.message === "PDF_NO_TEXT") throw error;
        throw new Error("INVALID_PDF");
      }
    }
    return { text: combineRegwatchFileTexts(texts), sourceLink, files, mode };
  }
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  return {
    text: typeof body.text === "string" ? body.text : "",
    sourceLink: safeHttpUrl(body.source_link),
    files: [],
    mode: normalizeRegwatchExtractMode(body.mode),
  };
}

function validateSourceFiles(files: File[]): void {
  if (files.length > maxFiles) throw new Error("TOO_MANY_FILES");
  if (files.some((file) => file.size > maxFileBytes)) throw new Error("FILE_TOO_LARGE");
  if (files.reduce((total, file) => total + file.size, 0) > maxTotalFileBytes) throw new Error("FILES_TOO_LARGE");
  if (files.some((file) => !/\.(?:txt|pdf)$/i.test(file.name))) throw new Error("INVALID_FILE_TYPE");
}

async function existingRegwatchKeys(db: D1Database, companyId: string, entries: RegwatchExtractedEntry[]): Promise<Set<string>> {
  const dates = [...new Set(entries.map((entry) => entry.entry_date))];
  const keys = new Set<string>();
  for (let start = 0; start < dates.length; start += 50) {
    const slice = dates.slice(start, start + 50);
    const rows = await db.prepare(`SELECT entry_date,title FROM reg_entries WHERE company_id=? AND entry_date IN (${slice.map(() => "?").join(",")})`).bind(companyId, ...slice).all<{ entry_date: string; title: string }>();
    for (const row of rows.results) keys.add(`${row.entry_date}\u0000${row.title}`);
  }
  return keys;
}

async function saveSourceFile(env: Env, userId: string, file: File): Promise<{ id: string; storageKey: string }> {
  const id = createId("file");
  const filename = safeFilename(file.name);
  const storageKey = `regwatch/${id}/${filename}`;
  const contentType = file.type || (filename.toLocaleLowerCase().endsWith(".pdf") ? "application/pdf" : "text/plain");
  const store = r2FileStore(env.FILES);
  await store.put(storageKey, file, contentType);
  try {
    await env.DB.prepare("INSERT INTO files (id,project_id,task_id,filename,size,content_type,storage_key,uploaded_by) VALUES (?,NULL,NULL,?,?,?,?,?)")
      .bind(id, filename, file.size, contentType, storageKey, userId).run();
  } catch (error) {
    await store.delete(storageKey);
    throw error;
  }
  return { id, storageKey };
}

async function cleanupSourceFiles(env: Env, files: Array<{ id: string; storageKey: string }>): Promise<void> {
  for (const file of files) {
    await env.FILES.delete(file.storageKey);
    await env.DB.prepare("DELETE FROM files WHERE id=?").bind(file.id).run();
  }
}

/** 稽核紀錄附上第一個錯誤（截短），事後查得到是被擋還是格式變了。 */
const firstError = (stats: { errors: string[] }) => stats.errors.length ? `, first_error=${stats.errors[0].slice(0, 200)}` : "";

v7Routes.post("/regwatch/tfda-fetch", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可立即抓取 TFDA" }, 403);
  // 立即抓取只替自己的公司建草稿；每日排程才替所有使用中的公司各建一份。
  // 抓取時會用語言模型整理公告，算進公司的 AI 用量。
  const quota = await chargeOrQuotaResponse(c.env, user.company_id);
  if (quota) return c.json({ error: quota }, 429);
  const stats = await fetchTfdaDrafts(c.env, { companyIds: [user.company_id] });
  await writeAudit(c.env.DB, user, "tfda_fetch", "reg_entry", "tfda_rss", `TFDA RSS 抓取：new_drafts=${stats.new_drafts}, skipped_ref=${stats.skipped_ref}, skipped_rejected=${stats.skipped_rejected}, skipped_dup=${stats.skipped_dup}, ai_fallback=${stats.ai_fallback}, errors=${stats.errors.length}${firstError(stats)}`);
  return c.json(stats);
});

v7Routes.post("/regwatch/approve-all", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可核准草稿" }, 403);
  const result = await c.env.DB.prepare("UPDATE reg_entries SET status='published',updated_at=CURRENT_TIMESTAMP WHERE status='draft' AND company_id=?").bind(user.company_id).run();
  const approved = result.meta.changes ?? 0;
  await writeAudit(c.env.DB, user, "approve_all", "reg_entry", "drafts", `批次核准 TFDA 草稿：approved=${approved}`);
  return c.json({ approved });
});

v7Routes.post("/regwatch/drafts/batch", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可批次處理草稿" }, 403);
  const input = parseRegwatchDraftBatchInput(await c.req.json().catch(() => null));
  if (!input) return c.json({ error: "批次操作須指定 approve 或 delete，並提供 1 至 100 個 id" }, 422);
  const result = await processRegwatchDraftBatch(c.env, input, user.id, user.company_id);
  await writeAudit(
    c.env.DB,
    user,
    "regwatch_draft_batch",
    "reg_entry",
    "drafts",
    `批次草稿操作：action=${input.action}, requested=${input.ids.length}, processed=${result.processed}, skipped=${result.skipped}`,
  );
  return c.json(result);
});

v7Routes.post("/regwatch/:id/approve", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可核准草稿" }, 403);
  const entry = await c.env.DB.prepare("SELECT title,status,brief_confirmed FROM reg_entries WHERE id=? AND company_id=?").bind(c.req.param("id"), user.company_id).first<{ title: string; status: string; brief_confirmed: number }>();
  if (!entry) return c.json({ error: "找不到法規動態" }, 404);
  if (entry.status !== "draft") return c.json({ error: "此法規動態不是待審草稿" }, 422);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const shown = (field: string) => typeof body[field] === "string" && body[field] ? body[field] : null;
  // 核准時一併確認摘要，但只限核准的人畫面上看到的那一份（內容逐欄相同）。排程可能在頁面開著時才寫入或重寫草稿，
  // 沒看過的就只發布公告，摘要維持待確認。比對寫在 UPDATE 裡，不會有先讀後寫的空檔。批次核准不走這裡。
  await c.env.DB.prepare("UPDATE reg_entries SET status='published',brief_confirmed=CASE WHEN brief_title IS NOT NULL AND impact_level IS NOT NULL AND brief_title IS ? AND impact_level IS ? AND brief_impact IS ? AND brief_action IS ? THEN 1 ELSE brief_confirmed END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='draft'").bind(shown("brief_title"), shown("impact_level"), shown("brief_impact"), shown("brief_action"), c.req.param("id"), user.company_id).run();
  const briefConfirmed = Number(await c.env.DB.prepare("SELECT brief_confirmed AS value FROM reg_entries WHERE id=?").bind(c.req.param("id")).first<number>("value")) === 1;
  if (briefConfirmed && !entry.brief_confirmed) await dropUnreviewedLinks(c.env.DB, c.req.param("id"), Array.isArray(body.project_ids) ? body.project_ids.filter((id): id is string => typeof id === "string") : []);
  await writeAudit(c.env.DB, user, "approve", "reg_entry", c.req.param("id"), `核准 TFDA 草稿「${entry.title}」`);
  return c.json({ ok: true });
});

v7Routes.post("/regwatch/ai-extract", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可使用 AI 匯入" }, 403);
  let input: ExtractInput;
  try {
    input = await readExtractInput(c.req.raw);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "TOO_MANY_FILES") return c.json({ error: "一次最多上傳 5 個檔案" }, 422);
    if (code === "FILE_TOO_LARGE") return c.json({ error: "單一檔案不可超過 10 MB" }, 422);
    if (code === "FILES_TOO_LARGE") return c.json({ error: "檔案總量不可超過 25 MB" }, 422);
    if (code === "INVALID_FILE_TYPE") return c.json({ error: "僅支援 .txt 或 .pdf 檔案" }, 422);
    if (code === "MULTIPLE_INPUTS") return c.json({ error: "請擇一貼上文字或上傳檔案" }, 422);
    if (code === "PDF_NO_TEXT") return c.json({ error: "此 PDF 無文字層，請貼上文字或提供文字版" }, 422);
    if (code === "INVALID_PDF") return c.json({ error: "無法讀取 PDF，請確認檔案含可擷取的文字層" }, 422);
    throw error;
  }
  const text = input.text.trim();
  if (!text) return c.json({ error: "請貼上公告文字或上傳檔案" }, 422);
  try { ensureRegwatchTextLimit(text); } catch { return c.json({ error: "文字內容不可超過 120,000 字元" }, 422); }
  const quota = await chargeOrQuotaResponse(c.env, user.company_id);
  if (quota) return c.json({ error: quota }, 429);
  try {
    const extracted = await extractRegwatchEntries(c.env, text, input.mode);
    if (!extracted.length) return c.json({ error: "AI 服務暫時無法使用，可改用手動新增" }, 502);
    const entries = markRegwatchDuplicates(extracted.map((entry) => ({ ...entry, link: input.sourceLink ?? undefined })), await existingRegwatchKeys(c.env.DB, user.company_id, extracted));
    return c.json({ entries });
  } catch (error) {
    console.error(JSON.stringify({ message: "regwatch ai extract failed", error: error instanceof Error ? error.message : String(error) }));
    return c.json({ error: "AI 服務暫時無法使用，可改用手動新增" }, 502);
  }
});

function validateBatchEntry(value: unknown): RegwatchExtractedEntry | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const date = typeof item.entry_date === "string" ? item.entry_date : "";
  const type = item.entry_type === "meeting" ? "meeting" : item.entry_type === "announcement" ? "announcement" : null;
  const line = typeof item.product_line === "string" && productLines.has(item.product_line) ? item.product_line as RegwatchExtractedEntry["product_line"] : null;
  const title = typeof item.title === "string" ? item.title.trim() : "";
  const category = typeof item.category === "string" ? item.category.trim() : "";
  const keyPoints = typeof item.key_points === "string" ? item.key_points.trim() : "";
  const link = safeHttpUrl(item.link) ?? undefined;
  if (!isIsoDate(date) || !type || !line || !title || title.length > 100 || category.length > 10) return null;
  return { entry_date: date, entry_type: type, product_line: line, category, title, key_points: keyPoints, link };
}

v7Routes.post("/regwatch/batch", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可使用 AI 匯入" }, 403);
  const contentType = c.req.header("content-type") ?? "";
  let rawEntries: unknown;
  let files: File[] = [];
  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.raw.formData();
    const entryText = form.get("entries");
    try { rawEntries = typeof entryText === "string" ? JSON.parse(entryText) : null; }
    catch { return c.json({ error: "匯入條目 JSON 格式不正確" }, 422); }
    files = [...form.getAll("files"), ...form.getAll("file")]
      .filter((value): value is File => value instanceof File && value.size > 0);
    try { validateSourceFiles(files); }
    catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "TOO_MANY_FILES") return c.json({ error: "一次最多上傳 5 個檔案" }, 422);
      if (code === "FILE_TOO_LARGE") return c.json({ error: "單一檔案不可超過 10 MB" }, 422);
      if (code === "FILES_TOO_LARGE") return c.json({ error: "檔案總量不可超過 25 MB" }, 422);
      return c.json({ error: "原始檔須為 .txt 或 .pdf" }, 422);
    }
    if (!files.length) return c.json({ error: "請至少上傳一個原始檔" }, 422);
  } else {
    const body = await c.req.json().catch(() => ({})) as { entries?: unknown };
    rawEntries = body.entries;
  }
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > 500) return c.json({ error: "匯入條目須為 1 至 500 筆" }, 422);
  const entries = rawEntries.map(validateBatchEntry);
  if (entries.some((entry) => entry === null)) return c.json({ error: "匯入條目欄位不合規" }, 422);
  const savedFiles: Array<{ id: string; storageKey: string }> = [];
  try {
    for (const file of files) savedFiles.push(await saveSourceFile(c.env, user.id, file));
  } catch (error) {
    await cleanupSourceFiles(c.env, savedFiles);
    throw error;
  }
  const fileId = savedFiles[0]?.id ?? null;
  const pendingEntries = (entries as RegwatchExtractedEntry[]).map((entry) => ({ id: createId("reg"), entry }));
  const statements = pendingEntries.map(({ id, entry }) => c.env.DB.prepare("INSERT OR IGNORE INTO reg_entries (id,entry_date,entry_type,product_line,category,title,key_points,link,created_by,file_id,company_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, entry.entry_date, entry.entry_type, entry.product_line, entry.category || null, entry.title, entry.key_points || null, entry.link || null, user.id, fileId, user.company_id));
  let results: D1Result[];
  try {
    results = await c.env.DB.batch(statements);
  } catch (error) {
    await cleanupSourceFiles(c.env, savedFiles);
    throw error;
  }
  const created = results.reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
  const skipped = entries.length - created;
  const createdEntryIds = pendingEntries.filter((_, index) => (results[index].meta.changes ?? 0) > 0).map(({ id }) => id);
  if (savedFiles.length && createdEntryIds.length) {
    try {
      await c.env.DB.batch(createdEntryIds.flatMap((entryId) => savedFiles.map((file, position) => c.env.DB.prepare("INSERT INTO reg_entry_files (entry_id,file_id,position) VALUES (?,?,?)").bind(entryId, file.id, position))));
    } catch (error) {
      await c.env.DB.batch(createdEntryIds.map((entryId) => c.env.DB.prepare("DELETE FROM reg_entries WHERE id=?").bind(entryId)));
      await cleanupSourceFiles(c.env, savedFiles);
      throw error;
    }
  } else if (savedFiles.length) {
    await cleanupSourceFiles(c.env, savedFiles);
  }
  await writeAudit(c.env.DB, user, "regwatch_ai_import", "reg_entry", created > 0 && fileId ? fileId : "batch", `AI 匯入法規動態：created=${created}, skipped=${skipped}, files=${created > 0 ? savedFiles.length : 0}`);
  return c.json({ created, skipped, entry_ids: createdEntryIds, file_id: created > 0 ? fileId : null, file_ids: created > 0 ? savedFiles.map((file) => file.id) : [] });
});

/** 一筆法規動態最多掛幾個附件（含 AI 匯入時帶進來的）。 */
const maxEntryFiles = 10;

/** 上傳的 PDF 必須真的是 PDF（開頭 %PDF-），不能只靠副檔名；TXT 必須是 UTF-8 文字。 */
async function contentMatchesExtension(file: File): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (/\.pdf$/i.test(file.name)) return String.fromCharCode(...head) === "%PDF-";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    return true;
  } catch {
    return false;
  }
}

async function regwatchEntryForFiles(db: D1Database, id: string, companyId: string) {
  return db.prepare("SELECT id,title,file_id FROM reg_entries WHERE id=? AND company_id=?").bind(id, companyId).first<{ id: string; title: string; file_id: string | null }>();
}

/** 既有法規動態補上附件（PDF／TXT）。權限與編輯法規動態相同：RA/PV 組與管理員，只限自己公司的條目。 */
v7Routes.post("/regwatch/:id/files", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可維護法規動態" }, 403);
  const entry = await regwatchEntryForFiles(c.env.DB, c.req.param("id"), user.company_id);
  if (!entry) return c.json({ error: "找不到法規動態" }, 404);
  if (!(c.req.header("content-type") ?? "").includes("multipart/form-data")) return c.json({ error: "請上傳檔案" }, 422);
  const form = await c.req.raw.formData();
  const files = [...form.getAll("files"), ...form.getAll("file")].filter((value): value is File => value instanceof File && value.size > 0);
  if (!files.length) return c.json({ error: "請選擇要上傳的檔案" }, 422);
  try { validateSourceFiles(files); }
  catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "TOO_MANY_FILES") return c.json({ error: `一次最多上傳 ${maxFiles} 個檔案` }, 422);
    if (code === "FILE_TOO_LARGE") return c.json({ error: "單一檔案不可超過 10 MB" }, 422);
    if (code === "FILES_TOO_LARGE") return c.json({ error: "檔案總量不可超過 25 MB" }, 422);
    return c.json({ error: "附件須為 .pdf 或 .txt" }, 422);
  }
  for (const file of files) if (!(await contentMatchesExtension(file))) return c.json({ error: `「${safeFilename(file.name)}」的內容與副檔名不符，請確認是 PDF 或純文字檔` }, 422);
  const existing = await c.env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position),-1) AS last FROM reg_entry_files WHERE entry_id=?").bind(entry.id).first<{ n: number; last: number }>();
  const legacy = entry.file_id && !(await c.env.DB.prepare("SELECT 1 AS found FROM reg_entry_files WHERE entry_id=? AND file_id=?").bind(entry.id, entry.file_id).first()) ? 1 : 0;
  if ((existing?.n ?? 0) + legacy + files.length > maxEntryFiles) return c.json({ error: `每筆法規動態最多 ${maxEntryFiles} 個附件` }, 422);
  const saved: Array<{ id: string; storageKey: string }> = [];
  try {
    for (const file of files) saved.push(await saveSourceFile(c.env, user.id, file));
    const start = (existing?.last ?? -1) + 1;
    await c.env.DB.batch(saved.map((file, index) => c.env.DB.prepare("INSERT INTO reg_entry_files (entry_id,file_id,position) VALUES (?,?,?)").bind(entry.id, file.id, start + index)));
  } catch (error) {
    await cleanupSourceFiles(c.env, saved);
    throw error;
  }
  await c.env.DB.prepare("UPDATE reg_entries SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(entry.id).run();
  const names = files.map((file) => safeFilename(file.name));
  await writeAudit(c.env.DB, user, "regwatch_file_upload", "reg_entry", entry.id, `法規動態「${entry.title}」上傳附件：${names.join("、")}`);
  return c.json({ files: saved.map((file, index) => ({ id: file.id, filename: names[index], size: files[index].size })) }, 201);
});

/** 移除法規動態的附件；檔案若不再被任何法規動態使用，連同儲存的檔案一起刪除。 */
v7Routes.delete("/regwatch/:id/files/:fileId", async (c) => {
  const user = c.get("user");
  if (!canManageRegwatch(user)) return c.json({ error: "僅 RA/PV 組成員與管理員可維護法規動態" }, 403);
  const entry = await regwatchEntryForFiles(c.env.DB, c.req.param("id"), user.company_id);
  if (!entry) return c.json({ error: "找不到法規動態" }, 404);
  const fileId = c.req.param("fileId");
  const file = await c.env.DB.prepare("SELECT id,filename,storage_key FROM files WHERE id=? AND project_id IS NULL").bind(fileId).first<{ id: string; filename: string; storage_key: string }>();
  const linked = file && (entry.file_id === fileId || await c.env.DB.prepare("SELECT 1 AS found FROM reg_entry_files WHERE entry_id=? AND file_id=?").bind(entry.id, fileId).first());
  if (!file || !linked) return c.json({ error: "找不到附件" }, 404);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM reg_entry_files WHERE entry_id=? AND file_id=?").bind(entry.id, fileId),
    c.env.DB.prepare("UPDATE reg_entries SET file_id=CASE WHEN file_id=? THEN NULL ELSE file_id END, updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(fileId, entry.id),
  ]);
  // AI 匯入時同一份原始檔可能掛在多筆法規動態上；還有人用就只解除這一筆的關聯。
  const references = await c.env.DB.prepare("SELECT (SELECT COUNT(*) FROM reg_entry_files WHERE file_id=?) + (SELECT COUNT(*) FROM reg_entries WHERE file_id=?) AS value").bind(fileId, fileId).first<number>("value");
  if (!references) {
    await c.env.FILES.delete(file.storage_key);
    await c.env.DB.prepare("DELETE FROM files WHERE id=?").bind(fileId).run();
  }
  await writeAudit(c.env.DB, user, "regwatch_file_delete", "reg_entry", entry.id, `法規動態「${entry.title}」移除附件：${file.filename}`);
  return c.json({ ok: true, deleted_file: !references });
});
