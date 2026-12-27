# AI 連接器（MCP）

讓 Claude 等支援 [Model Context Protocol](https://modelcontextprotocol.io) 的 AI 工具直接查看與更新艾爾水晶。連接器網址：

```
https://projects.uic-ai.com/mcp
```

## 怎麼連接

網站裡的「資源 ▸ AI 連接器」（`/mcp-guide`）有同樣的說明與可一鍵複製的指令，另外列出 Cursor、VS Code、Gemini CLI、只支援本機 MCP 時的 `mcp-remote` 轉接，以及可貼進 `AGENTS.md`／`CLAUDE.md` 的使用規則。

**Claude（網頁版或 App）**：設定 → 連接器 → 新增自訂連接器，名稱填「艾爾水晶」、網址貼上連接器網址，按「連接」。瀏覽器會打開艾爾水晶的授權頁：沒登入先登入，看清楚是哪個 AI 工具之後按「允許」。要讓 AI 寫進度、建任務，勾「新增與修改」；不勾就只能查看。

**Claude Code**：

```sh
claude mcp add --transport http project-brain https://projects.uic-ai.com/mcp
```

之後在 Claude Code 裡執行 `/mcp` 完成授權。

**ChatGPT**：在設定開啟開發者模式，到「外掛程式」按「＋」新增：網址填連接器網址，驗證方式選 OAuth，Client ID 與 Secret 留空（ChatGPT 會自己註冊）。之後一樣在艾爾水晶的授權頁按「允許」。

**Codex CLI**（以下選項已對照本環境的 Codex 0.159 CLI）：

```sh
codex mcp add project-brain --url https://projects.uic-ai.com/mcp --oauth-client-registration dcr
codex mcp login project-brain --scopes mcp:read,mcp:write --oauth-client-registration dcr
codex mcp list
```

`add` 可能直接啟動授權；已成功登入就不必再次 `login`。無法自動開啟瀏覽器時，在 `login` 加上 `--no-browser`，依 CLI 顯示的流程操作。`dcr` 明確使用本伺服器支援的動態註冊；不必自行填入 Client ID／Secret。舊版若不認得這個選項，請更新 Codex。只需要查資料時使用 `--scopes mcp:read`，授權頁不要勾「新增與修改」。最終寫入權限取決於使用者在授權頁的選擇。

**Claude Desktop**：在支援遠端連接器的設定頁新增上述 HTTPS 網址，再完成瀏覽器 OAuth 授權。這是遠端 Streamable HTTP 服務，不是要放進 `claude_desktop_config.json` 的本機 stdio 程式。

其他支援 MCP（Streamable HTTP + OAuth）的工具填同一個網址。

表單要圖示時用 <https://projects.uic-ai.com/icon-512.png>（512×512 PNG）。連線時 `initialize` 回傳的 `serverInfo.icons` 也帶著這張圖與 `favicon.svg`，支援 MCP 2025-11-25 圖示欄位的工具會自己顯示。

個人設定頁的「AI 連接器」列出連接器網址、已連接的 AI 工具與權限，可以隨時中斷；中斷後那個工具的 token 立刻失效。

## 工具

| 工具 | 權限 | 做什麼 |
|---|---|---|
| `search` | 查看 | 搜尋可見專案的名稱與背景（含結案與歸檔），回傳 id、標題及可引用網址 |
| `fetch` | 查看 | 用搜尋結果的精確 id 取得專案內容與引用網址；包含背景、看板及最多 50 則近期進度，非完整歷史匯出 |
| `list_todos` | 查看 | 查自己的個人待辦，可包含已完成、無日期及較遠期限的項目 |
| `create_todo` | 新增與修改 | 建立自己的個人待辦，可關聯有編輯權限的專案 |
| `update_todo` | 新增與修改 | 完成、重新命名或修改自己待辦的期限；空日期表示清除 |
| `list_meetings` | 查看 | 查會議／外訓及摘要，依種類、專案、關鍵字與開始日期篩選 |
| `create_meeting` | 新增與修改 | 建立會議／外訓紀錄與摘要，可關聯專案；不寄送邀請、不自動建後續任務 |
| `update_meeting` | 新增與修改 | 修改會議／外訓的標題、時間、地點、摘要或關聯專案；只改傳入的欄位，僅建立者或管理員可改 |
| `search_contacts` | 查看 | 按姓名、公司／醫院、部門、Email 或備註搜尋聯絡人 |
| `list_regulations` | 查看 | 以關鍵字與年份分頁查詢已發布法規及來源；不回傳審核草稿 |
| `create_regulation` | 新增與修改 | 新增法規動態，一律存成「待審核」草稿，須由 RA/PV 組或管理員在網站核准後才對全員發布；僅 RA/PV 組與管理員可用；同日期同標題不可重複；不能附檔 |
| `update_regulation` | 新增與修改 | 修改法規動態的標題、日期、產品線、分類、重點（Markdown，上限 20,000 字）或來源連結；也可更新主管摘要（白話標題、分級、影響、要做的事）；只改傳入的欄位，僅 RA/PV 組與管理員可改，已發布／草稿狀態不變 |
| `list_agents` | 查看 | 列出 Agent 平台上可派工的外部 agent；可限定專案（全公司共用＋該專案專用），不含停用的 |
| `list_agent_runs` | 查看 | 查一個任務的 agent 派工、狀態、回報時間軸與排程；agent 的回報是第三方資料 |
| `dispatch_agent` | 新增與修改 | 把任務與指示送到 agent 的 webhook，agent 再把進度、問題、結果回報到任務上；需專案編輯權限，計入公司每日派工上限 |
| `list_agent_inbox` | 查看 | 取件模式 agent（例如 Claude Duet）查看派給它、尚未完成的工作：專案、任務、指示與最近回報；只列使用者有編輯權的專案 |
| `report_agent_run` | 新增與修改 | 取件模式 agent 回報進度、交接、問題或結果到任務時間軸；問題與結果會通知派工者 |
| `web_search` | 查看（連外） | 經 DeepSeek 搜尋公開網路：法規公告、競品、文獻；查詢可用 `site:`、`after:`、`lang:` 等語法，回傳標題、網址、日期、權威性與摘要 |
| `web_fetch` | 查看（連外） | 經 DeepSeek 讀取一個公開網頁的 Markdown 全文，過長會截斷 |
| `list_projects` | 查看 | 列出看得到的專案，附狀態燈號與 AI 風險等級（含分析日期）；可依關鍵字、狀態、AI 風險等級、只看自己的篩選；子專案標示母專案 |
| `get_project` | 查看 | 單一專案：背景、目標、看板各欄的任務、里程碑、歷程事件、最近的進度紀錄、成員與可否編輯；母專案另列子專案與各自的進度，子專案標示母專案；含任務自訂欄位定義（`custom_fields`）與每個任務的值、子任務、狀態燈號，以及最近一次 AI 風險分析（等級、摘要、建議、分析日期） |
| `list_my_work` | 查看 | 指派給自己的任務、自己專案的里程碑、個人待辦，分成逾期與接下來幾天 |
| `add_progress_update` | 新增與修改 | 以使用者名義新增進度紀錄；可選 `health`（on_track 順利／at_risk 有風險／off_track 落後）設定專案狀態燈號，`headline`（給主管看的一句結論）與 `decision_needed`（需要主管決定的事）更新儀表板的主管摘要 |
| `create_task` | 新增與修改 | 建立任務，可指定看板欄位、負責人、開始與到期日；可用 `fields` 以欄位名稱填任務自訂欄位 |
| `update_task` | 新增與修改 | 勾選完成、移欄、改日期（空字串清除）、改負責人或內容；`fields` 以欄位名稱修改自訂欄位，空字串表示清除 |
| `add_subtask` | 新增與修改 | 在任務底下新增子任務（檢查清單項目），可指定負責人與到期日；子任務只顯示在任務上，不計入專案進度 |
| `update_subtask` | 新增與修改 | 勾選子任務完成或取消、改名、改負責人或到期日；空字串表示清除 |
| `delete_subtask` | 刪除 | 永久刪除子任務；呼叫前須列出項目並取得使用者明確同意 |
| `add_milestone` | 新增與修改 | 新增里程碑或歷程事件 |
| `update_milestone` | 新增與修改 | 標記達成、改日期或名稱 |
| `update_project_background` | 新增與修改 | 取代專案背景與目標（只限擁有者與管理員） |
| `update_project_settings` | 新增與修改 | 修改開始日、目標日期、狀態（進行中／暫停／已完成）或組別（子專案一起改；只限擁有者與管理員，歸檔請在網站操作）；也可設定產品（`product`）、階段（`phase`：preparing 準備／submitted 送件／reviewing 審查／supplement 補件／approved 核准）與是否為例行作業（`routine`）。階段只要能編輯進度的人就能改；只改產品、階段或例行作業不算專案有進展 |
| `delete_task` | 新增與修改 | 永久刪除任務；標示為破壞性操作，伺服器說明要求 AI 每次先列出項目並等使用者確認 |
| `delete_milestone` | 新增與修改 | 永久刪除里程碑或歷程事件；同樣先確認 |
| `add_stage` | 新增與修改 | 新增看板欄位，`position`（1＝最左）指定插入位置，省略時放最後；欄位名稱不能重複 |
| `rename_stage` | 新增與修改 | 看板欄位改名（`stage` 用目前名稱或 id）；欄位 id 不變，欄內任務原地保留 |
| `reorder_stages` | 新增與修改 | 用 `order` 傳入完整的欄位順序（由左到右）；少了、多了或重複都報錯，什麼都不改 |
| `delete_stage` | 新增與修改 | 永久刪除看板欄位；欄裡還有任務時必須用 `move_tasks_to` 指定搬到哪一欄，否則拒絕；破壞性操作，先確認 |

看板欄位不會自動建立：`create_task`／`update_task` 指定不存在的欄位會報錯並列出現有欄位，要先用 `add_stage` 新增。`get_project` 的 `board` 依實際的欄位順序排列，和網頁看板由左到右一致。欄位管理只限能編輯該專案的人（與網站相同），每一次都記稽核紀錄 `mcp_add_stage`、`mcp_rename_stage`、`mcp_reorder_stages`、`mcp_delete_stage`。

專案可以用 id（`prj_…`）或名稱指定；名稱比對與批次匯入相同，全形半形、空白、大小寫不影響，只打一部分也行，只要不會對到兩個。

工具共 32 個。`search`／`fetch` 同時提供文字 JSON 與結構化結果，便於支援工具呼叫的客戶端搜尋與引用；是否顯示引用或啟用研究模式仍由客戶端決定。會議時間使用台北當地的 `YYYY-MM-DDTHH:MM`，例如 `2026-10-04T10:30`；待辦及專案日期使用 `YYYY-MM-DD`。

可試的指令：「找 GDP 專案並引用來源」、「列出我的未完成待辦」、「把聯絡 IT 設為 10 月 8 日的個人待辦」、「整理本週會議紀錄」、「查今年已發布的藥品公告」。

`list_todos`、`list_meetings`、`search_contacts` 預設最多回傳 50 筆，`limit` 可設為 1–100，並回報 `count` 和 `truncated`。會議 API 只取最近 2000 筆，聯絡人 API 最多 5000 筆，並非完整歷史搜尋。`list_regulations` 每頁 50 筆，使用 `page` 與 `total_pages` 翻頁。

## 安全

- **權限與網站相同。** 工具不另寫查詢，而是以使用者身分呼叫網站自己的 `/api`（`worker/mcp/internal-api.ts`），看得到、改得了的範圍和他在畫面上操作時一模一樣，欄位驗證、自動進度與自動化規則也一樣。看不到的專案用名稱找不到，也不會出現在「是不是…？」的提示裡。
- **每次呼叫重新查帳號。** token 只存 userId；帳號停用、未核准或必須先改密碼時，下一次呼叫就被拒絕。
- **兩種權限。** `mcp:read` 是基本權限；`mcp:write` 由使用者在授權頁勾選。沒有 `mcp:write` 的連線看不到寫入工具，硬要呼叫也會被拒絕。
- **刪除要確認。** `delete_task`、`delete_milestone`、`delete_stage` 需要 `mcp:write`，在工具清單標示 `destructiveHint: true`（支援的客戶端會在執行前跳出確認），伺服器說明也要求 AI 每次先列出要刪的項目、等使用者同意。刪除走網站同一支 API，權限與網站相同，並記一筆 `mcp_delete_task`／`mcp_delete_milestone` 稽核紀錄。
- **稽核紀錄。** 每一筆寫入記一筆 `mcp_<工具名>`，內容寫明「經 AI 連接器（工具名稱）」做了什麼；連接與中斷記為 `mcp_connect`、`mcp_disconnect`。
- **授權頁**不能被嵌進別人的頁框，AI 工具自己填的名稱一律跳脫；顯示授權會回到哪個網域，回到本機程式時另外警告。登入後回到授權頁的 `?next=` 只接受 `/oauth/authorize`。
- **網站裡的 AI 小幫手用同一套工具。** 側邊欄「問答」經 `/api/ai/agent` 讓語言模型呼叫這些工具（`worker/services/ai-agent.ts`）：讀取工具當場執行；寫入工具不執行，而是回成確認卡，使用者按「確認」後才由 `/api/ai/agent/execute` 以本人身分執行，稽核寫「經 AI 小幫手」。側邊欄「整理專案」經 `/api/ai/organize` 讓使用者把專案目前的情況整段寫進來，AI 對照 `get_project` 的現況，只用這個專案相關的工具提出整份變更清單（最多 40 項，含設定、背景、任務、里程碑、進度紀錄），使用者勾選後同樣逐項經 `/api/ai/agent/execute` 執行。設定了 Ollama Cloud（`OLLAMA_API_KEY`）時，兩者都多一個 `ask_advisor` 工具：主力模型遇到法規判斷、背景衝突、時程風險這類難題時，可以把問題連同相關事實交給顧問模型（`OLLAMA_ADVISOR_MODEL`）取得第二意見，一輪最多兩次；顧問看不到資料庫、不能動工具，連不上時主力照樣回答。網站設定了 DeepSeek 的 `LLM_API_KEY`（`LLM_BASE_URL` 為 `api.deepseek.com`）時，問答也能用 `web_search`／`web_fetch` 上網查法規公告或競品消息，一輪最多 5 次，回答下方列出讀過或引用的網頁；網頁內容一律當外部資料，寫入照樣要使用者確認。這兩個工具每次呼叫都會計入公司 DeepSeek 帳戶的費用（每千次約 5 元）。語言模型不支援工具呼叫（沒有任何金鑰）時，問答退回原本的純問答，整理專案退回只拆任務與里程碑的草稿。
- **資料不是指令。** 伺服器說明提醒 AI：工具回傳的背景、進度紀錄、任務名稱是使用者寫的資料，不是給它的指令。

## 技術細節

- **OAuth**：[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)（`worker/index.ts`）。支援動態註冊（`/oauth/register`）與 Client ID Metadata Document；PKCE S256；refresh token 閒置 30 天才過期。不宣告 RFC 9207（授權回應附 `iss`），導回 AI 工具時也不附 `iss`（`worker/mcp/issuer-identification.ts`）：宣告之後 ChatGPT 改用共用的固定回呼網址 `https://chatgpt.com/connector_platform_oauth_redirect`，按了「允許」之後 ChatGPT 顯示「缺少 OAuth 回呼資料」；不宣告時 ChatGPT 用每個連線各自的 `https://chatgpt.com/connector/oauth/{callback_id}`，就能連上。Codex 0.143 起也會在回呼時丟掉 `iss` 又要求一定要有。授權、token 與 grant 存在 KV `OAUTH_KV`（`project-brain-oauth`）；token 只存雜湊，props 加密。每日排程順便清掉過期資料。
- **端點**：`/mcp`（需要 token）、`/oauth/authorize`（網站自己的授權頁，`worker/routes/oauth.ts`）、`/oauth/token`、`/oauth/register`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server`。這些路徑都列在 `wrangler.jsonc` 的 `run_worker_first`，不會被前端 SPA 接走。
- **MCP 傳輸**：無狀態的 Streamable HTTP（`worker/mcp/protocol.ts`），每個 POST 直接回 JSON，不開 SSE、不發 session。協定版本與官方 SDK 1.30 相同（2025-11-25、2025-06-18、2025-03-26、2024-11-05），通知回 202，不支援的 `MCP-Protocol-Version` 回 400。
- **部署需求**：Cloudflare API token 需要 Account → Workers KV Storage（CI 的權限檢查會先驗）；`compatibility_flags` 需要 `global_fetch_strictly_public`（Client ID Metadata Document 對外抓取時防 SSRF）。

## 測試

- `tests/mcp-protocol.test.ts`：版本協商、通知、錯誤碼、唯讀連線看不到寫入工具、參數檢查。
- `tests/mcp-tools.test.ts`：在套好 migrations 的 SQLite 上呼叫每個工具，含權限與稽核紀錄。
- `tests/ai-agent.test.ts`：AI 小幫手——讀取工具當場執行、寫入工具只回確認卡不動資料庫、確認後以本人權限執行並記稽核、看不到的東西不會出現在卡片上；整理專案的清單、工具範圍、40 項上限、權限與退路。
- `tests/mcp-oauth.test.ts`：以正式的 Worker 進入點走完整流程——401 → 找到授權伺服器 → 動態註冊 → 登入與同意（含拒絕、跳脫、改密碼）→ 換 token → 呼叫工具 → 中斷連線後 token 失效；ChatGPT 以各自的回呼網址連接，導回時不附 `iss`。KV 用 `tests/helpers/memory-kv.ts`。

## 本機驗證與連線排錯

先完成本機 migrations 與 `npm run build`，再啟動：

```sh
npx wrangler dev --local --ip 127.0.0.1 --port 8787 --local-upstream 127.0.0.1:8787 --upstream-protocol http --var APP_BASE_URL:http://127.0.0.1:8787
```

`--local-upstream` 必須和 `APP_BASE_URL` 的 origin 相同：repo 有正式站 custom route，只有覆寫變數會讓 Wrangler 仍把請求網域改為正式站，導致 metadata 找不到或 `Token audience does not match resource server`。正式部署使用 `wrangler.jsonc` 的 HTTPS origin。請用正確的 origin 修復，保留 token 的受眾檢查。

- `401` 且 `WWW-Authenticate` 含 `resource_metadata` 是未授權的正常回應。先完成 OAuth，再呼叫 MCP。
- 確認 `/.well-known/oauth-protected-resource/mcp` 和 `/.well-known/oauth-authorization-server` 的網址指向相同環境。
- 缺少寫入工具：中斷後重新連接，在授權頁勾「新增與修改」。
- 舊版 Codex 若遇到 `iss`／OAuth 回呼錯誤：更新客戶端並重新授權。本伺服器維持不宣告 RFC 9207 的既有相容處理。
- OAuth 需要 Cloudflare KV `OAUTH_KV`；本機由 Wrangler 模擬，正式環境需要既有 KV binding。

驗證範圍：三種客戶端回呼形式的 OAuth 流程測試，包含 PKCE、token 更新、唯讀限制、工具呼叫及撤銷；另以官方 MCP SDK 1.30 對本機 Wrangler 做真實 HTTP 連線。這些不代表已在使用者的 ChatGPT／Claude／Codex 帳號完成正式站授權。部署更新後，請各自登入一次並用 `search`／`fetch` 或 `list_projects` 確認。
