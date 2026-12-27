import { Hono } from "hono";
import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import type { AppContext } from "./types";
import { originGuard, sessionAuth } from "./middleware/auth";
import { mountApiRoutes } from "./api";
import { oauthRoutes } from "./routes/oauth";
import { emailRoutes } from "./routes/email";
import { publicPageRoutes } from "./routes/public-pages";
import { agentCallbackRoutes } from "./routes/agents";
import { handleMcp, MCP_SCOPES, type McpProps } from "./mcp/handler";
import { AUTHORIZATION_SERVER_METADATA_PATH, withoutIssuerIdentification } from "./mcp/issuer-identification";
import { runDailyWorkflow } from "./services/cron";
import { regenerateMonthlyReports, regenerateWeeklyReports } from "./services/reports";
import { scheduledJobForCron } from "./services/schedule";
import { refreshStaleProjectRisks } from "./services/project-risk";
import { runAgentScheduler } from "./services/agent-platform";
import { draftPendingRegBriefs } from "./services/briefs";
import { sendWeeklyBriefs } from "./services/weekly-brief";
import { withSecurityHeaders } from "./services/security-headers";

const app = new Hono<AppContext>();

app.onError((error, c) => {
  console.error(JSON.stringify({ message: "request failed", error: error.message, path: c.req.path }));
  return c.json({ error: "伺服器發生錯誤" }, 500);
});

// 所有 Hono 路由的回應都補上安全標頭；OAuthProvider 自己產生的回應（/mcp、/oauth/token…）由下方 fetch 包裝處理。
app.use("*", async (c, next) => {
  await next();
  c.res = withSecurityHeaders(c.res); // Response.redirect 等回應的標頭是唯讀的，複製後再補
});
app.use("/api/*", originGuard);
app.use("/api/*", sessionAuth);
mountApiRoutes(app);
app.route("/oauth", oauthRoutes);
app.route("/email", emailRoutes);
// 外部 agent 回報：不用登入，改用每次派工專用的回報憑證（見 routes/agents.ts）。
app.route("/agent-callback", agentCallbackRoutes);
// 公開說明頁（不用登入）：隱私權政策與 AI 連接器說明。
app.route("/", publicPageRoutes);
app.notFound((c) => c.json({ error: "找不到資源" }, 404));

/**
 * AI 工具經 MCP 連接：/mcp 需要 OAuth token，其餘請求照舊交給網站。
 * OAuthProvider 同時提供授權伺服器的 metadata、token、動態註冊與撤銷端點；
 * 授權頁（/oauth/authorize）是網站自己的，用登入 cookie 確認是誰。
 * resource 必須是正式網址，所以依 APP_BASE_URL 建立（本機開發是 http://127.0.0.1:8787）。
 */
const providers = new Map<string, OAuthProvider<Env>>();

function oauthProvider(env: Env): OAuthProvider<Env> {
  const origin = new URL(env.APP_BASE_URL).origin;
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: { fetch: (request, env, ctx) => handleMcp(request, env, ctx as OAuthResourceContext<McpProps>) },
      defaultHandler: { fetch: (request, env, ctx) => app.fetch(request, env, ctx) },
      authorizeEndpoint: "/oauth/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: [MCP_SCOPES.read, MCP_SCOPES.write],
      requiredScopes: [MCP_SCOPES.read],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "艾爾水晶", bearer_methods_supported: ["header"] },
      clientIdMetadataDocumentEnabled: true,
      // 持續使用就不會過期；閒置 30 天才需要重新連接。
      refreshTokenIdleTTL: 30 * 86_400,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const response = await oauthProvider(env).fetch(request, env, ctx);
    return withSecurityHeaders(await (request.method === "GET" && new URL(request.url).pathname === AUTHORIZATION_SERVER_METADATA_PATH ? withoutIssuerIdentification(response) : response));
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const job = scheduledJobForCron(controller.cron);
    if (job === "daily-reminders") {
      ctx.waitUntil(runDailyWorkflow(env).then((result) => console.log(JSON.stringify({ message: "每日工作完成", ...result }))));
      // 清掉過期的 AI 連接器授權與 token。
      ctx.waitUntil(oauthProvider(env).purgeExpiredData(env).then((result) => console.log(JSON.stringify({ message: "清除過期 OAuth 資料", ...result }))).catch((error) => console.error(JSON.stringify({ message: "清除過期 OAuth 資料失敗", error: String(error) }))));
    }
    else if (job === "weekly-reports") {
      ctx.waitUntil(regenerateWeeklyReports(env).then((result) => console.log(JSON.stringify({ message: "AI 週報完成", ...result }))));
      // 台北時間週一 08:30：寄一頁專案摘要給有訂閱的人。
      ctx.waitUntil(sendWeeklyBriefs(env).then((result) => console.log(JSON.stringify({ message: "每週專案摘要", ...result }))).catch((error) => console.error(JSON.stringify({ message: "每週專案摘要失敗", error: String(error) }))));
    }
    else if (job === "monthly-reports") ctx.waitUntil(regenerateMonthlyReports(env).then((result) => console.log(JSON.stringify({ message: "AI 月報完成", ...result }))));
    else if (job === "project-risk") {
      ctx.waitUntil(refreshStaleProjectRisks(env).then((result) => {
        if (result.analyzed || result.failed) console.log(JSON.stringify({ message: "AI 風險分析排程", ...result }));
      }).catch((error) => console.error(JSON.stringify({ message: "AI 風險分析排程失敗", error: String(error) }))));
      // 每 10 分鐘替幾則還沒有主管摘要的法規起草（存成待確認，維護者確認後才對外顯示）。
      ctx.waitUntil(draftPendingRegBriefs(env).then((result) => {
        if (result.drafted || result.failed) console.log(JSON.stringify({ message: "法規摘要起草", ...result }));
      }).catch((error) => console.error(JSON.stringify({ message: "法規摘要排程失敗", error: String(error) }))));
      // 每 10 分鐘：送出到期的 agent 排程，並補送沒送出去的派工（例如自動化規則建立、但當下沒送的）。
      ctx.waitUntil(runAgentScheduler(env).then((result) => {
        if (result.scheduled || result.skipped || result.sent) console.log(JSON.stringify({ message: "Agent 排程", ...result }));
      }).catch((error) => console.error(JSON.stringify({ message: "Agent 排程失敗", error: String(error) }))));
    }
    else console.log(JSON.stringify({ message: "未知排程", cron: controller.cron }));
  },
} satisfies ExportedHandler<Env>;
