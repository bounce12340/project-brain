import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

declare global {
  interface Env {
    /** OAuth 授權、token 與已連接的 AI 工具（MCP 連接器）存在這裡。 */
    OAUTH_KV: KVNamespace;
    /** OAuthProvider 注入給一般請求的輔助函式：授權頁、列出與撤銷連線。 */
    OAUTH_PROVIDER: OAuthHelpers;
    /** Agent 平台加密 webhook 金鑰用的主金鑰（Worker secret，至少 32 字元）。 */
    AGENT_SECRET_KEY?: string;
    /** 每家公司每天最多派工幾次（預設 200）。 */
    AGENT_DAILY_DISPATCH_CAP?: string;
  }
}

export {};
