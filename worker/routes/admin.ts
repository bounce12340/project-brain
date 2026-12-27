import { Hono } from "hono";
import type { AppContext, Role } from "../types";
import { createId, writeAudit } from "../services/db";
import { hashPassword, randomToken, verifyPassword } from "../services/crypto";
import { optionalString, requiredString } from "../services/http";
import { sendMail } from "../services/mailer";
import { canManageRegistrations } from "../services/registration";
import { clearLoginThrottleForAccount } from "../services/login-throttle";
import { revokeUserAccess } from "../services/revoke-access";
import { groupInCompany, HOME_COMPANY_ID, userInCompany } from "../services/tenant";
import {
  isActiveApprovedAdmin,
  nextCredentialFailure,
  removesActiveApprovedAdmin,
  shouldBlockAdminMutation,
  successorEligibilityError,
  transferRoleSequence,
  type TransferCandidateState,
  type TransferMode,
} from "../services/admin-transfer";

export const adminRoutes = new Hono<AppContext>();

adminRoutes.use("*", async (c, next) => {
  if (!canManageRegistrations(c.get("user").role)) return c.json({ error: "僅限管理員" }, 403);
  return next();
});

/**
 * 管理員只管得到自己公司的帳號、組別與註冊申請。帳號經由組別屬於公司，
 * 所以「同公司」一律用 groups.company_id 判斷。
 */
const ACTIVE_ADMINS_IN_COMPANY = "SELECT COUNT(*) FROM users au JOIN groups ag ON ag.id=au.group_id WHERE au.role='admin' AND au.is_active=1 AND au.approval_status='approved' AND ag.company_id=?";
const LAST_ADMIN_ERROR = "系統至少需要一名管理員";

const countActiveAdmins = async (db: D1Database, companyId: string) => await db.prepare(`SELECT (${ACTIVE_ADMINS_IN_COMPANY}) AS value`).bind(companyId).first<number>("value") ?? 0;

/**
 * 系統管理員的帳號只有系統管理員能動。否則同公司的一般管理員可以重設它的密碼或改它的 Email，
 * 登入後就拿到所有公司的系統管理權。
 */
async function guardSystemAdmin(db: D1Database, actor: { id: string; is_system_admin: number }, targetId: string): Promise<boolean> {
  if (actor.is_system_admin === 1) return true;
  const target = await db.prepare("SELECT is_system_admin FROM users WHERE id=?").bind(targetId).first<number>("is_system_admin");
  return target !== 1;
}
const SYSTEM_ADMIN_PROTECTED = "系統管理員的帳號只能由系統管理員修改";
/** Email 已被使用時的訊息：不說是被哪家公司、哪個人用掉。 */
const EMAIL_UNAVAILABLE = "這個 Email 無法使用，請換一個";

/** 只有原本的公司才有的全系統設定（公開註冊開關、示範資料）。 */
const homeCompanyOnly = (companyId: string) => companyId === HOME_COMPANY_ID;

adminRoutes.get("/users", async (c) => {
  const [result, activeAdminCount] = await Promise.all([
    c.env.DB.prepare("SELECT u.id,u.email,u.name,u.role,u.group_id,u.must_change_password,u.email_notifications,u.weekly_brief,u.is_active,u.is_demo,u.approval_status,u.created_at,g.name AS group_name FROM users u JOIN groups g ON g.id=u.group_id WHERE g.company_id=? ORDER BY CASE u.approval_status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END,u.is_active DESC,u.name").bind(c.get("user").company_id).all(),
    countActiveAdmins(c.env.DB, c.get("user").company_id),
  ]);
  return c.json({ users: result.results, active_admin_count: activeAdminCount ?? 0 });
});

adminRoutes.get("/transfer/candidates", async (c) => {
  const result = await c.env.DB.prepare(`
    SELECT u.id,u.name,u.email,u.role,g.name AS group_name
    FROM users u JOIN groups g ON g.id=u.group_id
    WHERE u.is_active=1 AND u.approval_status='approved' AND u.role='member' AND g.company_id=?
    ORDER BY u.name,u.email
  `).bind(c.get("user").company_id).all();
  return c.json({ candidates: result.results });
});

adminRoutes.post("/transfer", async (c) => {
  const body: { successor_id?: unknown; mode?: unknown; password?: unknown } = await c.req.json().catch(() => ({}));
  const successorId = typeof body.successor_id === "string" ? body.successor_id : "";
  const mode = body.mode;
  const password = typeof body.password === "string" ? body.password : "";
  if (!successorId || (mode !== "co_admin" && mode !== "full_transfer") || !password) return c.json({ error: "請選擇接班人、模式並輸入目前密碼" }, 422);

  const currentUser = c.get("user");
  const actor = await c.env.DB.prepare("SELECT id,email,name,password_hash,role,is_active,approval_status,failed_count,locked_until FROM users WHERE id=?")
    .bind(currentUser.id).first<{ id: string; email: string; name: string; password_hash: string; role: Role; is_active: number; approval_status: "pending" | "approved" | "rejected"; failed_count: number; locked_until: string | null }>();
  if (!actor || !isActiveApprovedAdmin(actor)) return c.json({ error: "僅限啟用且已核准的管理員" }, 403);
  if (actor.locked_until && new Date(actor.locked_until).getTime() > Date.now()) return c.json({ error: "密碼驗證失敗次數過多，請稍後再試" }, 423);
  if (!(await verifyPassword(password, actor.password_hash))) {
    const failure = nextCredentialFailure(actor.failed_count);
    await c.env.DB.prepare("UPDATE users SET failed_count=?,locked_until=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(failure.failedCount, failure.lockedUntil, actor.id).run();
    return c.json({ error: "目前密碼不正確" }, 403);
  }

  const successor = await c.env.DB.prepare("SELECT u.id,u.email,u.name,u.role,u.is_active,u.approval_status FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id=? AND g.company_id=?")
    .bind(successorId, currentUser.company_id).first<{ id: string; email: string; name: string; role: Role; is_active: number; approval_status: "pending" | "approved" | "rejected" }>();
  const eligibilityError = successorEligibilityError(successor as TransferCandidateState | null, actor.id);
  if (eligibilityError || !successor) return c.json({ error: eligibilityError ?? "接班人不存在或不符合資格" }, 422);

  const transferMode = mode as TransferMode;
  const changes = transferRoleSequence(transferMode, actor.id, successor.id);
  const auditId = createId("audit");
  const successorNotificationId = createId("noti");
  const actorNotificationId = createId("noti");
  const auditSummary = `管理權移轉 mode=${transferMode} from=${actor.email} to=${successor.email}`;
  const actorBody = transferMode === "full_transfer"
    ? `管理權已完全移轉給 ${successor.name}，你的角色已調整為正職成員。`
    : `${successor.name} 已升為共同管理員，你仍保有管理權。`;
  const statements = changes.map((change) => c.env.DB.prepare("UPDATE users SET role=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(change.role, change.id));
  statements.push(
    c.env.DB.prepare("UPDATE users SET failed_count=0,locked_until=NULL WHERE id=?").bind(actor.id),
    c.env.DB.prepare("INSERT INTO notifications (id,user_id,type,title,body,link) VALUES (?,?,'admin_transfer','你已成為管理員',?,'/admin')").bind(successorNotificationId, successor.id, `${actor.name} 已將管理權授予你。`),
    c.env.DB.prepare("INSERT INTO notifications (id,user_id,type,title,body,link) VALUES (?,?,'admin_transfer','管理權已移轉',?,'/')").bind(actorNotificationId, actor.id, actorBody),
    c.env.DB.prepare("INSERT INTO audit_log (id,user_id,action,entity_type,entity_id,summary) VALUES (?,?,'admin_transfer','user',?,?)").bind(auditId, actor.id, successor.id, auditSummary),
  );
  await c.env.DB.batch(statements);

  const mailResults = { successor: false, current: false };
  try {
    mailResults.successor = (await sendMail(c.env, successor.email, "[艾爾水晶] 你已成為管理員", `您好 ${successor.name}，${actor.name} 已將管理權授予你。\n\n${c.env.APP_BASE_URL}/admin`)).sent;
  } catch (error) {
    console.error(JSON.stringify({ message: "successor transfer email failed", error: error instanceof Error ? error.message : "unknown" }));
  }
  try {
    mailResults.current = (await sendMail(c.env, actor.email, "[艾爾水晶] 管理權已移轉", `您好 ${actor.name}，${actorBody}\n\n${c.env.APP_BASE_URL}`)).sent;
  } catch (error) {
    console.error(JSON.stringify({ message: "current admin transfer email failed", error: error instanceof Error ? error.message : "unknown" }));
  }
  return c.json({ ok: true, mode: transferMode, successor: { id: successor.id, name: successor.name, email: successor.email }, email_sent: mailResults });
});

adminRoutes.get("/registrations", async (c) => {
  const [rows, enabled] = await Promise.all([
    c.env.DB.prepare(`
      SELECT u.id,u.name,u.email,u.role,u.group_id,u.created_at,g.name AS group_name
      FROM users u JOIN groups g ON g.id=u.group_id
      WHERE u.approval_status='pending' AND g.company_id=?
      ORDER BY u.created_at
    `).bind(c.get("user").company_id).all(),
    c.env.DB.prepare("SELECT value FROM app_settings WHERE key='registration_enabled'").first<string>("value"),
  ]);
  // 公開註冊開關只屬於原本的公司；其他公司的管理員看不到它的狀態，畫面上也不顯示開關。
  const ownsSwitch = homeCompanyOnly(c.get("user").company_id);
  return c.json({ registrations: rows.results, enabled: ownsSwitch && enabled === "1", public_registration: ownsSwitch });
});

adminRoutes.post("/registrations/:userId/approve", async (c) => {
  const body: { role?: string; group_id?: string } = await c.req.json().catch(() => ({}));
  const registration = await c.env.DB.prepare("SELECT u.id,u.name,u.email,u.role,u.group_id,u.approval_status FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id=? AND g.company_id=?")
    .bind(c.req.param("userId"), c.get("user").company_id).first<{ id: string; name: string; email: string; role: Role; group_id: string; approval_status: string }>();
  if (!registration) return c.json({ error: "找不到註冊申請" }, 404);
  if (registration.approval_status !== "pending") return c.json({ error: "此申請已處理" }, 422);
  const role = (body.role ?? registration.role) as Role;
  const groupId = body.group_id ?? registration.group_id;
  if (!(["member", "intern"] as string[]).includes(role)) return c.json({ error: "核准角色只能是正職成員或實習生" }, 422);
  if (!(await groupInCompany(c.env.DB, groupId, c.get("user").company_id))) return c.json({ error: "所選組別不存在" }, 422);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET approval_status='approved',role=?,group_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND approval_status='pending'").bind(role, groupId, registration.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(registration.id),
  ]);
  await writeAudit(c.env.DB, c.get("user"), "registration_approved", "user", registration.id, `核准註冊 ${registration.email}（${role}）`);
  let emailSent = false;
  try {
    emailSent = (await sendMail(c.env, registration.email, "[艾爾水晶] 帳號已核准", `您好 ${registration.name}，您的帳號已核准，現在可以登入。\n\n${c.env.APP_BASE_URL}/login`)).sent;
  } catch (error) {
    console.error(JSON.stringify({ message: "registration approval email failed", error: error instanceof Error ? error.message : "unknown" }));
  }
  return c.json({ ok: true, email_sent: emailSent });
});

adminRoutes.post("/registrations/:userId/reject", async (c) => {
  const registration = await c.env.DB.prepare("SELECT u.id,u.name,u.email,u.approval_status FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id=? AND g.company_id=?")
    .bind(c.req.param("userId"), c.get("user").company_id).first<{ id: string; name: string; email: string; approval_status: string }>();
  if (!registration) return c.json({ error: "找不到註冊申請" }, 404);
  if (registration.approval_status !== "pending") return c.json({ error: "此申請已處理" }, 422);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET approval_status='rejected',updated_at=CURRENT_TIMESTAMP WHERE id=? AND approval_status='pending'").bind(registration.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(registration.id),
  ]);
  await writeAudit(c.env.DB, c.get("user"), "registration_rejected", "user", registration.id, `拒絕註冊 ${registration.email}`);
  let emailSent = false;
  try {
    emailSent = (await sendMail(c.env, registration.email, "[艾爾水晶] 註冊申請結果", `您好 ${registration.name}，很抱歉，您的帳號申請未通過。如有疑問，請聯絡系統管理員。`)).sent;
  } catch (error) {
    console.error(JSON.stringify({ message: "registration rejection email failed", error: error instanceof Error ? error.message : "unknown" }));
  }
  return c.json({ ok: true, email_sent: emailSent });
});

adminRoutes.post("/registration-toggle", async (c) => {
  // 沒有邀請碼的公開註冊會進到原本的公司，只有那家公司的管理員能開關。
  if (!homeCompanyOnly(c.get("user").company_id)) return c.json({ error: "公開註冊只屬於原本的公司；請用邀請碼讓同仁加入" }, 403);
  const body: { enabled?: unknown } = await c.req.json().catch(() => ({}));
  if (typeof body.enabled !== "boolean") return c.json({ error: "enabled 必須是布林值" }, 422);
  await c.env.DB.prepare("INSERT INTO app_settings (key,value) VALUES ('registration_enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(body.enabled ? "1" : "0").run();
  await writeAudit(c.env.DB, c.get("user"), "registration_toggle", "setting", "registration_enabled", body.enabled ? "開放自助註冊" : "關閉自助註冊");
  return c.json({ enabled: body.enabled });
});

adminRoutes.post("/users", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const name = requiredString(body, "name");
  const email = requiredString(body, "email")?.toLowerCase();
  const groupId = requiredString(body, "group_id");
  const role = requiredString(body, "role") as Role | null;
  const password = requiredString(body, "password");
  if (!name || !email || !groupId || !role || !["admin", "member", "intern"].includes(role) || !password || password.length < 8) return c.json({ error: "帳號資料不完整，密碼至少 8 碼" }, 422);
  if (!(await groupInCompany(c.env.DB, groupId, c.get("user").company_id))) return c.json({ error: "所選組別不存在" }, 422);
  const id = createId("usr");
  try {
    await c.env.DB.prepare("INSERT INTO users (id,email,name,password_hash,role,group_id,must_change_password) VALUES (?,?,?,?,?,?,1)").bind(id, email, name, await hashPassword(password), role, groupId).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) return c.json({ error: EMAIL_UNAVAILABLE }, 422);
    throw error;
  }
  await writeAudit(c.env.DB, c.get("user"), "create", "user", id, `建立帳號 ${email}`);
  return c.json({ id }, 201);
});

adminRoutes.patch("/users/:id", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const companyId = c.get("user").company_id;
  const current = await c.env.DB.prepare("SELECT u.name,u.email,u.role,u.group_id,u.is_active,u.email_notifications,u.approval_status FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id=? AND g.company_id=?").bind(c.req.param("id"), companyId).first<{ name: string; email: string; role: Role; group_id: string; is_active: number; email_notifications: number; approval_status: "pending" | "approved" | "rejected" }>();
  if (!current) return c.json({ error: "找不到使用者" }, 404);
  if (!(await guardSystemAdmin(c.env.DB, c.get("user"), c.req.param("id")))) return c.json({ error: SYSTEM_ADMIN_PROTECTED }, 403);
  const nextRole = optionalString(body, "role") ?? current.role;
  if (!["admin", "member", "intern"].includes(nextRole)) return c.json({ error: "角色不正確" }, 422);
  const nextIsActive = "is_active" in body ? (body.is_active ? 1 : 0) : current.is_active;
  const nextGroupId = optionalString(body, "group_id") ?? current.group_id;
  // 換組只能換到同公司的組，否則等於把帳號搬到別家公司。
  if (nextGroupId !== current.group_id && !(await groupInCompany(c.env.DB, nextGroupId, companyId))) return c.json({ error: "所選組別不存在" }, 422);
  const activeAdminCount = await countActiveAdmins(c.env.DB, companyId);
  if (shouldBlockAdminMutation(current, nextRole as Role, nextIsActive, activeAdminCount)) return c.json({ error: LAST_ADMIN_ERROR }, 422);
  const removesAdmin = removesActiveApprovedAdmin(current, nextRole as Role, nextIsActive) ? 1 : 0;
  let result: D1Result;
  try {
    result = await c.env.DB.prepare(`
      UPDATE users SET name=?,email=?,role=?,group_id=?,is_active=?,email_notifications=?,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND (?=0 OR (${ACTIVE_ADMINS_IN_COMPANY})>1)
    `).bind(optionalString(body, "name") ?? current.name, optionalString(body, "email")?.toLowerCase() ?? current.email, nextRole, nextGroupId, nextIsActive, "email_notifications" in body ? (body.email_notifications ? 1 : 0) : current.email_notifications, c.req.param("id"), removesAdmin, companyId).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) return c.json({ error: EMAIL_UNAVAILABLE }, 422);
    throw error;
  }
  if (removesAdmin && result.meta.changes === 0) return c.json({ error: LAST_ADMIN_ERROR }, 422);
  if ("weekly_brief" in body) await c.env.DB.prepare("UPDATE users SET weekly_brief=? WHERE id=?").bind(body.weekly_brief ? 1 : 0, c.req.param("id")).run();
  // 停用或換 Email 後，舊 session 與 AI 連接器授權不能繼續有效。
  const nextEmail = optionalString(body, "email")?.toLowerCase() ?? current.email;
  if ((current.is_active === 1 && nextIsActive === 0) || nextEmail !== current.email) await revokeUserAccess(c.env, c.req.param("id"));
  await writeAudit(c.env.DB, c.get("user"), "update", "user", c.req.param("id"), "更新帳號資料");
  return c.json({ ok: true });
});

adminRoutes.delete("/users/:id", async (c) => {
  if (c.req.param("id") === c.get("user").id) return c.json({ error: "不可停用目前登入帳號" }, 422);
  const companyId = c.get("user").company_id;
  const target = await c.env.DB.prepare("SELECT u.email,u.role,u.is_active,u.approval_status FROM users u JOIN groups g ON g.id=u.group_id WHERE u.id=? AND g.company_id=?").bind(c.req.param("id"), companyId).first<{ email: string; role: Role; is_active: number; approval_status: "pending" | "approved" | "rejected" }>();
  if (!target) return c.json({ error: "找不到使用者" }, 404);
  if (!(await guardSystemAdmin(c.env.DB, c.get("user"), c.req.param("id")))) return c.json({ error: SYSTEM_ADMIN_PROTECTED }, 403);
  if (target.approval_status === "pending" || target.approval_status === "rejected") {
    await c.env.DB.prepare("DELETE FROM users WHERE id=?").bind(c.req.param("id")).run();
    await writeAudit(c.env.DB, c.get("user"), "delete", "user", c.req.param("id"), `刪除未核准帳號 ${target.email}`);
    return c.json({ ok: true, deleted: true });
  }
  const activeAdminCount = await countActiveAdmins(c.env.DB, companyId);
  if (shouldBlockAdminMutation(target, target.role, 0, activeAdminCount)) return c.json({ error: LAST_ADMIN_ERROR }, 422);
  const removesAdmin = isActiveApprovedAdmin(target) ? 1 : 0;
  const result = await c.env.DB.prepare(`UPDATE users SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND (?=0 OR (${ACTIVE_ADMINS_IN_COMPANY})>1)`)
    .bind(c.req.param("id"), removesAdmin, companyId).run();
  if (removesAdmin && result.meta.changes === 0) return c.json({ error: LAST_ADMIN_ERROR }, 422);
  await revokeUserAccess(c.env, c.req.param("id"));
  await writeAudit(c.env.DB, c.get("user"), "deactivate", "user", c.req.param("id"), "停用帳號");
  return c.json({ ok: true });
});

adminRoutes.post("/users/:id/reset-password", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const temporaryPassword = requiredString(body, "password") ?? `Brain-${randomToken(6)}`;
  if (temporaryPassword.length < 8) return c.json({ error: "臨時密碼至少 8 碼" }, 422);
  if (!(await userInCompany(c.env.DB, c.req.param("id"), c.get("user").company_id))) return c.json({ error: "找不到使用者" }, 404);
  if (!(await guardSystemAdmin(c.env.DB, c.get("user"), c.req.param("id")))) return c.json({ error: SYSTEM_ADMIN_PROTECTED }, 403);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash=?,must_change_password=1,failed_count=0,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(await hashPassword(temporaryPassword), c.req.param("id")),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(c.req.param("id")),
  ]);
  await revokeUserAccess(c.env, c.req.param("id"));
  const target = await c.env.DB.prepare("SELECT email FROM users WHERE id=?").bind(c.req.param("id")).first<{ email: string }>();
  if (target) await clearLoginThrottleForAccount(c.env.DB, target.email);
  await writeAudit(c.env.DB, c.get("user"), "reset_password", "user", c.req.param("id"), "重設臨時密碼");
  return c.json({ temporary_password: temporaryPassword });
});

adminRoutes.get("/groups", async (c) => c.json({ groups: (await c.env.DB.prepare("SELECT id,name,type FROM groups WHERE company_id=? ORDER BY name").bind(c.get("user").company_id).all()).results }));

adminRoutes.post("/groups", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const name = requiredString(body, "name");
  const type = requiredString(body, "type");
  if (!name || !type || !["clinical", "bd", "general", "qa"].includes(type)) return c.json({ error: "組別資料不正確" }, 422);
  const id = createId("grp");
  try {
    await c.env.DB.prepare("INSERT INTO groups (id,name,type,company_id) VALUES (?,?,?,?)").bind(id, name, type, c.get("user").company_id).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) return c.json({ error: "已經有同名的組別" }, 422);
    throw error;
  }
  await writeAudit(c.env.DB, c.get("user"), "create", "group", id, `建立組別「${name}」`);
  return c.json({ id }, 201);
});

adminRoutes.patch("/groups/:id", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const current = await c.env.DB.prepare("SELECT name,type FROM groups WHERE id=? AND company_id=?").bind(c.req.param("id"), c.get("user").company_id).first<{ name: string; type: string }>();
  if (!current) return c.json({ error: "找不到組別" }, 404);
  await c.env.DB.prepare("UPDATE groups SET name=?,type=? WHERE id=?").bind(optionalString(body, "name") ?? current.name, optionalString(body, "type") ?? current.type, c.req.param("id")).run();
  await writeAudit(c.env.DB, c.get("user"), "update", "group", c.req.param("id"), "更新組別");
  return c.json({ ok: true });
});

adminRoutes.delete("/groups/:id", async (c) => {
  if (!(await groupInCompany(c.env.DB, c.req.param("id"), c.get("user").company_id))) return c.json({ error: "找不到組別" }, 404);
  try {
    await c.env.DB.prepare("DELETE FROM groups WHERE id=?").bind(c.req.param("id")).run();
  } catch {
    return c.json({ error: "此組別仍被帳號、專案或模板使用" }, 422);
  }
  await writeAudit(c.env.DB, c.get("user"), "delete", "group", c.req.param("id"), "刪除組別");
  return c.json({ ok: true });
});

/** 階段範本每家公司各自一份；管理員只管得到自己公司的。 */
adminRoutes.get("/templates", async (c) => c.json({ templates: (await c.env.DB.prepare("SELECT * FROM stage_templates WHERE company_id=? ORDER BY name").bind(c.get("user").company_id).all()).results }));

adminRoutes.post("/templates", async (c) => {
  const user = c.get("user");
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const name = requiredString(body, "name");
  const stages = body.stages;
  if (!name || !Array.isArray(stages) || !stages.length || !stages.every((item) => typeof item === "string" && item.trim())) return c.json({ error: "模板名稱與階段不正確" }, 422);
  const groupId = optionalString(body, "group_id");
  if (groupId && !(await groupInCompany(c.env.DB, groupId, user.company_id))) return c.json({ error: "找不到組別" }, 422);
  const id = createId("tpl");
  try {
    await c.env.DB.prepare("INSERT INTO stage_templates (id,name,group_id,stages_json,company_id) VALUES (?,?,?,?,?)").bind(id, name, groupId, JSON.stringify(stages), user.company_id).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) return c.json({ error: "已經有同名的模板" }, 422);
    throw error;
  }
  await writeAudit(c.env.DB, user, "create", "template", id, `建立模板「${name}」`);
  return c.json({ id }, 201);
});

adminRoutes.patch("/templates/:id", async (c) => {
  const user = c.get("user");
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const current = await c.env.DB.prepare("SELECT name,group_id,stages_json FROM stage_templates WHERE id=? AND company_id=?").bind(c.req.param("id"), user.company_id).first<{ name: string; group_id: string | null; stages_json: string }>();
  if (!current) return c.json({ error: "找不到模板" }, 404);
  const nextGroup = "group_id" in body ? optionalString(body, "group_id") : current.group_id;
  if (nextGroup && nextGroup !== current.group_id && !(await groupInCompany(c.env.DB, nextGroup, user.company_id))) return c.json({ error: "找不到組別" }, 422);
  const stages = Array.isArray(body.stages) && body.stages.every((item) => typeof item === "string" && item.trim()) ? body.stages : JSON.parse(current.stages_json);
  try {
    await c.env.DB.prepare("UPDATE stage_templates SET name=?,group_id=?,stages_json=? WHERE id=? AND company_id=?").bind(optionalString(body, "name") ?? current.name, nextGroup, JSON.stringify(stages), c.req.param("id"), user.company_id).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) return c.json({ error: "已經有同名的模板" }, 422);
    throw error;
  }
  await writeAudit(c.env.DB, user, "update", "template", c.req.param("id"), "更新階段模板");
  return c.json({ ok: true });
});

adminRoutes.delete("/templates/:id", async (c) => {
  const user = c.get("user");
  const result = await c.env.DB.prepare("DELETE FROM stage_templates WHERE id=? AND company_id=?").bind(c.req.param("id"), user.company_id).run();
  if (!(result.meta.changes ?? 0)) return c.json({ error: "找不到模板" }, 404);
  await writeAudit(c.env.DB, user, "delete", "template", c.req.param("id"), "刪除階段模板");
  return c.json({ ok: true });
});

adminRoutes.get("/audit-log", async (c) => {
  const page = Math.max(1, Number(c.req.query("page")) || 1);
  const pageSize = 30;
  // 只看自己公司的人做的事；系統排程（沒有操作者）的紀錄屬於原本的公司。
  const companyId = c.get("user").company_id;
  const scope = "FROM audit_log a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN groups g ON g.id=u.group_id WHERE (g.company_id=? OR (a.user_id IS NULL AND ?=?))";
  const [rows, total] = await Promise.all([
    c.env.DB.prepare(`SELECT a.*,u.name AS user_name ${scope} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`).bind(companyId, companyId, HOME_COMPANY_ID, pageSize, (page - 1) * pageSize).all(),
    c.env.DB.prepare(`SELECT COUNT(*) AS value ${scope}`).bind(companyId, companyId, HOME_COMPANY_ID).first<number>("value"),
  ]);
  return c.json({ audit_log: rows.results, page, total: total ?? 0, total_pages: Math.ceil((total ?? 0) / pageSize) });
});

adminRoutes.post("/clear-demo", async (c) => {
  if (!homeCompanyOnly(c.get("user").company_id)) return c.json({ error: "示範資料只屬於原本的公司" }, 403);
  const demoProjects = await c.env.DB.prepare("SELECT id FROM projects WHERE is_demo=1").all<{ id: string }>();
  const demoUsers = await c.env.DB.prepare("SELECT id FROM users WHERE is_demo=1").all<{ id: string }>();
  const cleanup = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM projects WHERE is_demo=1"),
    c.env.DB.prepare(`
      DELETE FROM users WHERE is_demo=1 AND (
        role!='admin' OR is_active!=1 OR approval_status!='approved'
        OR EXISTS (SELECT 1 FROM users AS keeper WHERE keeper.is_demo=0 AND keeper.role='admin' AND keeper.is_active=1 AND keeper.approval_status='approved')
      )
    `),
  ]);
  const deletedProjects = cleanup[0]?.meta.changes ?? 0;
  const deletedUsers = cleanup[1]?.meta.changes ?? 0;
  const preservedUsers = demoUsers.results.length - deletedUsers;
  await writeAudit(c.env.DB, c.get("user"), "clear_demo", "system", "demo", `清除 ${deletedProjects} 個專案與 ${deletedUsers} 個帳號${preservedUsers ? `；為保留最後管理員而略過 ${preservedUsers} 個帳號` : ""}`);
  return c.json({ deleted_projects: deletedProjects, deleted_users: deletedUsers, preserved_users: preservedUsers });
});

adminRoutes.post("/test-email", async (c) => {
  const user = c.get("user");
  try {
    const result = await sendMail(c.env, user.email, "[艾爾水晶] 測試信", `您好 ${user.name}，這是艾爾水晶-專案進度的寄信功能測試。\n\n${c.env.APP_BASE_URL}`);
    if (!result.sent) return c.json({ ...result, error: "沒有設定寄信服務" }, 503);
    return c.json(result);
  } catch (error) {
    const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
    return c.json({ sent: false, code, error: `寄信失敗：${error instanceof Error ? error.message : String(error)}` }, 503);
  }
});
