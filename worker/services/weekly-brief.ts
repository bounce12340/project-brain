import { BRIEF_TEXT } from "../../src/brief-i18n";
import { buildBriefBoard, changesByProject, daysUntil, DUE_SOON_DAYS, isLate, QUIET_DAYS, QUIET_DUE_DAYS, shortDate, type BriefItem, type BriefProject, type ProjectChange } from "../../src/project-brief";
import { PHASE_LABEL } from "../../src/project-phase";
import { escapeHtml } from "../mcp/consent-page";
import { accessFrom, projectRows } from "../routes/projects";
import type { AuthUser } from "../types";
import { regKeySince } from "./briefs";
import { MailSuppressedError, type MailResult } from "./mailer";
import { sendNotificationMail } from "./notification-mail";
import { canViewProject } from "./permissions";
import { CHANGE_DAYS, openMilestones, recentChanges } from "./project-overview";
import { HEALTH_LABEL } from "./project-health";
import { loadActiveUser } from "./session-user";
import { taipeiDate } from "./time";

/**
 * 每週一寄的一頁專案摘要，內容與儀表板的主管摘要相同：待決定、需要注意、近 7 天的變化、需行動的法規。
 * 一律以收件人自己的權限產生；保密專案不寫進信裡，信件會被轉寄、也會留在信箱。
 */
interface MailItem { title: string; url?: string; lines: string[] }
interface MailSection { title: string; items: MailItem[] }
export interface WeeklyBrief { subject: string; text: string; html: string; empty: boolean }

const text = BRIEF_TEXT.zh;

export function describeChange(change: ProjectChange): string {
  switch (change.kind) {
    case "health": return change.from ? `燈號由「${HEALTH_LABEL[change.from]}」改為「${HEALTH_LABEL[change.to]}」` : `標為「${HEALTH_LABEL[change.to]}」`;
    case "headline": return `結論更新：${change.text}`;
    case "phase": return `進入「${PHASE_LABEL.zh[change.phase]}」階段`;
    case "milestone": return `完成「${change.text}」`;
    case "created": return "新增專案";
    case "completed": return "已完成";
    case "archived": return "已封存";
  }
}

/** 為什麼需要注意：燈號、日期，來自子專案時標出是哪一個。 */
function reasons(item: BriefItem<BriefProject>, today: string): string {
  const from = (id: string, name: string) => id === item.project.id ? "" : `（${name}）`;
  const parts: string[] = [];
  if (item.lit && item.light && item.light !== "on_track") parts.push(`${HEALTH_LABEL[item.light]}${from(item.lit.id, item.lit.name)}`);
  if (item.keyDate) {
    const { date, title, project } = item.keyDate;
    const left = daysUntil(date, today);
    // 和儀表板一樣：暫停的專案日期過了不寫逾期，也不倒數。
    const note = isLate(project, today) ? ` ${text.overdue}` : project.status !== "paused" && project.progress < 100 && left >= 0 && left <= (item.idle ? QUIET_DUE_DAYS : DUE_SOON_DAYS) ? `，剩 ${left} 天` : "";
    parts.push(`${title ?? text.target} ${shortDate(date, today)}${note}${from(project.id, project.name)}`);
  }
  if (item.idle) parts.push(`超過 ${QUIET_DAYS} 天沒更新`);
  return parts.join("；");
}

export async function buildWeeklyBrief(env: Env, user: AuthUser, now = Date.now()): Promise<WeeklyBrief> {
  const db = env.DB;
  const today = taipeiDate(new Date(now));
  const origin = new URL(env.APP_BASE_URL).origin;
  const rows = await projectRows(db, user.company_id);
  // 母專案保密時，子專案也不寫進信裡，就算它自己的可見性沒有跟著改。
  const confidential = new Set(rows.filter((row) => row.visibility === "private").map((row) => row.id));
  const visible = rows.filter((row) => !confidential.has(row.id) && !(row.parent_id && confidential.has(row.parent_id)) && canViewProject(user, accessFrom(row)));
  const ongoing = visible.filter((row) => row.status === "active" || row.status === "paused");
  const [milestones, changes, regulations] = await Promise.all([
    openMilestones(db, ongoing.map((row) => row.id)),
    recentChanges(db, visible.map((row) => row.id), now),
    db.prepare("SELECT brief_title,brief_action,COUNT(*) OVER () AS total FROM reg_entries WHERE company_id=? AND status='published' AND brief_confirmed=1 AND impact_level='action' AND entry_date>=? ORDER BY entry_date DESC, created_at DESC LIMIT 3")
      .bind(user.company_id, regKeySince(today)).all<{ brief_title: string; brief_action: string | null; total: number }>(),
  ]);
  const next = new Map<string, { title: string; due_date: string }>();
  for (const row of milestones) if (!next.has(row.project_id)) next.set(row.project_id, row);
  const board = buildBriefBoard(ongoing.map((row) => ({ ...row, phase: null, next_milestone: next.get(row.id) ?? null }) as BriefProject), now);
  const link = (id: string) => `${origin}/projects/${id}`;
  const changed = changesByProject(changes, visible);
  const regTotal = regulations.results[0]?.total ?? 0;
  const sections: MailSection[] = [
    { title: `${text.decisions}（${board.decisions.length}）`, items: board.decisions.map((project) => ({ title: project.name, url: link(project.id), lines: [project.decision_needed ?? ""] })) },
    { title: `${text.section.attention}（${board.sections.attention.length}）`, items: board.sections.attention.map((item) => ({ title: item.project.name, url: link(item.project.id), lines: [reasons(item, today), item.project.headline ?? ""].filter(Boolean) })) },
    { title: `近 ${CHANGE_DAYS} 天的變化（${changed.length}）`, items: changed.map((row) => ({ title: row.project.name, url: link(row.project.id), lines: row.changes.map(describeChange) })) },
    { title: `${text.regulations}（${regTotal}）`, items: regulations.results.map((row) => ({ title: row.brief_title, url: `${origin}/regwatch`, lines: row.brief_action ? [`${text.action}：${row.brief_action}`] : [] })) },
  ].filter((section) => section.items.length > 0);
  const { ongoing: moving, quiet } = board.sections;
  const nothing = sections.length ? "" : "這週沒有需要你處理的事。";
  const rest = `另有 ${moving.length} 案進行中${quiet.length ? `、${quiet.length} 案超過 ${QUIET_DAYS} 天沒更新` : ""}。`;
  const counts = [board.decisions.length ? `${board.decisions.length} 件待決定` : "", board.sections.attention.length ? `${board.sections.attention.length} 案需注意` : ""].filter(Boolean).join("、") || "沒有需要處理的事";
  return {
    subject: `[艾爾水晶] 每週專案摘要 ${shortDate(today, today)}：${counts}`,
    empty: sections.length === 0,
    text: [...(nothing ? [nothing] : []), ...sections.map((section) => [`【${section.title}】`, ...section.items.flatMap((item) => [`・${item.title}`, ...item.lines.map((line) => `　${line}`)])].join("\n")), rest, `完整內容：${origin}/`, "保密專案不列在信裡。"].join("\n\n"),
    html: `<div style="max-width:640px;margin:0 auto;padding:16px;font:15px/1.7 system-ui,-apple-system,'PingFang TC','Microsoft JhengHei',sans-serif;color:#1e2638">${nothing ? `<p style="margin:0">${nothing}</p>` : ""}${sections.map((section) => `<h2 style="margin:24px 0 8px;padding-bottom:4px;border-bottom:1px solid #cdd3d9;font-size:16px">${escapeHtml(section.title)}</h2>${section.items.map((item) => `<div style="margin:0 0 12px"><a href="${escapeHtml(item.url ?? origin)}" style="color:#1e2638;font-weight:700;text-decoration:none">${escapeHtml(item.title)}</a>${item.lines.map((line) => `<div style="color:#5b6577">${escapeHtml(line)}</div>`).join("")}</div>`).join("")}`).join("")}<p style="margin:24px 0 0">${escapeHtml(rest)}</p><p><a href="${escapeHtml(origin)}/" style="color:#2a5da8;font-weight:700">開啟儀表板</a></p><p style="color:#5b6577;font-size:13px">保密專案不列在信裡。</p></div>`,
  };
}

const mailBrief = (env: Env, user: AuthUser, brief: WeeklyBrief) => sendNotificationMail(env, { id: user.id, email: user.email }, brief.subject, brief.text, { list: "weekly", html: brief.html });

export async function sendWeeklyBrief(env: Env, user: AuthUser, now = Date.now()): Promise<MailResult> {
  return mailBrief(env, user, await buildWeeklyBrief(env, user, now));
}

/**
 * 排程（每週一早上）：寄給有訂閱的人。內容先產生好，再記下今天寄過、然後寄出，重跑不會重複；
 * 寄信服務偶爾失敗就當場再試一次。一個人失敗不影響其他人。
 */
export async function sendWeeklyBriefs(env: Env, now = Date.now()): Promise<{ sent: number; skipped: number; failed: number }> {
  const today = taipeiDate(new Date(now));
  const rows = (await env.DB.prepare("SELECT id FROM users WHERE weekly_brief=1 AND is_active=1 AND approval_status='approved' AND weekly_brief_sent_on IS NOT ? ORDER BY id").bind(today).all<{ id: string }>()).results;
  const result = { sent: 0, skipped: 0, failed: 0 };
  for (const { id } of rows) {
    try {
      const user = await loadActiveUser(env.DB, id);
      const brief = user && await buildWeeklyBrief(env, user, now);
      const claimed = brief && await env.DB.prepare("UPDATE users SET weekly_brief_sent_on=? WHERE id=? AND weekly_brief=1 AND weekly_brief_sent_on IS NOT ?").bind(today, id, today).run();
      if (!user || !brief || !claimed || !claimed.meta.changes) { result.skipped += 1; continue; }
      const mail = await mailBrief(env, user, brief).catch((error) => { if (error instanceof MailSuppressedError) throw error; return mailBrief(env, user, brief); });
      if (mail.sent) result.sent += 1; else result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      console.error(JSON.stringify({ message: "每週摘要寄送失敗", user_id: id, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return result;
}
