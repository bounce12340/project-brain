import { Hono } from "hono";
import { writeAudit } from "../services/db";
import { consumeDailyLimit } from "../services/rate-limit";
import { sendWeeklyBrief } from "../services/weekly-brief";
import type { AppContext } from "../types";

/** 個人設定裡的「每週專案摘要」：看設定、開關、寄一份給自己看。收件人一律是登入者本人。 */
export const weeklyBriefRoutes = new Hono<AppContext>();
const SENDS_PER_DAY = 5;

weeklyBriefRoutes.get("/", async (c) => c.json({ enabled: await c.env.DB.prepare("SELECT weekly_brief FROM users WHERE id=?").bind(c.get("user").id).first<number>("weekly_brief") === 1 }));

weeklyBriefRoutes.put("/", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  if (typeof body.enabled !== "boolean") return c.json({ error: "請選擇開啟或關閉" }, 422);
  const user = c.get("user");
  await c.env.DB.prepare("UPDATE users SET weekly_brief=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(body.enabled ? 1 : 0, user.id).run();
  await writeAudit(c.env.DB, user, "update", "user", user.id, `${body.enabled ? "開啟" : "關閉"}每週專案摘要`);
  return c.json({ enabled: body.enabled });
});

weeklyBriefRoutes.post("/send", async (c) => {
  const user = c.get("user");
  if (!(await consumeDailyLimit(c.env.DB, "weekly_brief_send", user.id, SENDS_PER_DAY))) return c.json({ error: `一天最多寄 ${SENDS_PER_DAY} 份，請明天再試` }, 429);
  try {
    const result = await sendWeeklyBrief(c.env, user);
    return result.sent ? c.json({ ok: true, email: user.email }) : c.json({ error: "寄信服務還沒設定好，請聯絡系統管理員" }, 503);
  } catch (error) {
    console.error(JSON.stringify({ message: "每週摘要試寄失敗", user_id: user.id, error: error instanceof Error ? error.message : String(error) }));
    return c.json({ error: "寄送失敗，請稍後再試" }, 503);
  }
});
