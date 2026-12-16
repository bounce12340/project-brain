/**
 * Agent 平台的「personal agent 對接教學」（Markdown，管理頁上展開閱讀）。
 * 內容要跟 worker/services/agent-platform.ts 的實際行為一致：簽章格式、逾時、重試、回報規則。
 */
const WORKER_EXAMPLE = String.raw`
export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") return new Response("ok");
    const body = await request.text(); // 一定要用原始內容驗證，不要先 JSON.parse 再轉回字串
    if (!(await verify(request.headers.get("X-AirCrystal-Signature"), body, env.AIRCRYSTAL_SIGNING_SECRET))) {
      return new Response("bad signature", { status: 401 });
    }
    const job = JSON.parse(body);
    ctx.waitUntil(work(job, env)); // 先回 200，工作在背景做（艾爾水晶只等 10 秒）
    return new Response("accepted", { status: 202 });
  },
};

async function verify(header, body, secret) {
  const parts = Object.fromEntries((header ?? "").split(",").map((part) => part.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false; // 超過 5 分鐘的請求一律拒絕
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return expected.length === (parts.v1 ?? "").length && expected === parts.v1;
}

async function report(job, kind, content, status) {
  const response = await fetch(job.callback.url, {
    method: "POST",
    headers: { Authorization: job.callback.authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ kind, content, ...(status ? { status } : {}) }),
  });
  if (!response.ok) console.log("回報失敗", response.status, await response.text());
}

async function work(job, env) {
  await report(job, "progress", "收到，開始處理「" + (job.task?.title ?? "") + "」", "in_progress");
  // ……在這裡呼叫你的 agent（LLM、腳本、n8n……），job.instruction 是使用者的指示……
  const answer = "## 結果\n\n- 第一點\n- 第二點";
  await report(job, "result", answer, "done");
}
`.trim();

const PYTHON_EXAMPLE = String.raw`
# 只用 Python 標準函式庫；在自己電腦上跑：python3 agent.py
import hashlib, hmac, json, os, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

SECRET = os.environ["AIRCRYSTAL_SIGNING_SECRET"].encode()

def verify(header, body):
    parts = dict(item.split("=", 1) for item in (header or "").split(",") if "=" in item)
    t = parts.get("t", "")
    if not t.isdigit() or abs(time.time() - int(t)) > 300:
        return False
    expected = hmac.new(SECRET, f"{t}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))

def report(job, kind, content, status=None):
    payload = {"kind": kind, "content": content, **({"status": status} if status else {})}
    request = urllib.request.Request(job["callback"]["url"], data=json.dumps(payload).encode(), method="POST",
        headers={"Authorization": job["callback"]["authorization"], "Content-Type": "application/json"})
    urllib.request.urlopen(request, timeout=30)

def work(job):
    report(job, "progress", "收到，開始處理", "in_progress")
    # ……在這裡呼叫你的 agent，job["instruction"] 是使用者的指示……
    report(job, "result", "## 結果\n\n完成了。", "done")

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not verify(self.headers.get("X-AirCrystal-Signature"), body):
            self.send_response(401); self.end_headers(); return
        threading.Thread(target=work, args=(json.loads(body),)).start()  # 先回應，背景處理
        self.send_response(202); self.end_headers()

HTTPServer(("127.0.0.1", 8787), Handler).serve_forever()
`.trim();

const fence = (lang: string, code: string) => "```" + lang + "\n" + code + "\n```";

export const AGENT_GUIDE = {
  zh: {
    title: "Personal agent 對接教學",
    summary: "把你自己的 agent（自己電腦上的程式、Cloudflare Worker、n8n／Make 流程、各家 AI agent 的 webhook）接上艾爾水晶，大約 15 分鐘。",
    body: [
      "### 運作方式",
      "1. 你在任務上按「派工」（或由自動化規則、排程、AI 小幫手代為派工）。",
      "2. 艾爾水晶把任務內容與指示 `POST` 到你的 agent 的 webhook 網址，並附上簽章。",
      "3. 你的 agent 驗證簽章、先回 `2xx`，再在背景工作。",
      "4. agent 用派工內容裡的 `callback` 回報進度、交接、問題與結果，任務上的時間軸即時更新；有問題或結果時會通知派工者。",
      "### 第 1 步：準備一個公開的 https 網址",
      "艾爾水晶只會呼叫**公開的 https 網址**（443 埠、不能是 IP 或 localhost、不跟隨轉址、10 秒逾時）。三種常見做法：",
      "| 做法 | 適合 | 網址長相 |\n| --- | --- | --- |\n| Cloudflare Worker（免費，建議） | 一直在線的 agent | `https://my-agent.你的帳號.workers.dev` |\n| 自己電腦＋Cloudflare Tunnel | agent 跑在自己電腦上 | `https://xxxx.trycloudflare.com` |\n| n8n／Make 的 Webhook 節點 | 不寫程式、用流程串接 | 平台給的 webhook 網址 |",
      "**agent 跑在自己電腦上**：先啟動 agent（例如下方 Python 範例聽 `127.0.0.1:8787`），再執行 `cloudflared tunnel --url http://localhost:8787`，把印出的 `https://….trycloudflare.com` 網址填進艾爾水晶。快速通道每次重開網址都會變，長期使用請建立具名通道（Cloudflare Zero Trust → Tunnels）。電腦關機或睡眠時派工會在重試 3 次後顯示「送出失敗」。",
      "### 第 2 步：在艾爾水晶新增 agent",
      "1. 左側選單「資源 → Agent 平台」→「新增 agent」。",
      "2. 填名稱與 webhook 網址。個人用的 agent 請勾選**個人專用（只有我能派工）**，避免別人把工作派到你的電腦；也可以再把「使用範圍」限定在某個專案。",
      "3. 如果你的網址需要自己的驗證（例如 n8n 的 Header Auth），填「驗證標頭名稱」與「值」，會加密保存。",
      "4. 建立後畫面會顯示一次**簽章金鑰**（`acs_…`）。把它存成 agent 的環境變數 `AIRCRYSTAL_SIGNING_SECRET`（Worker 用 `npx wrangler secret put AIRCRYSTAL_SIGNING_SECRET`），不要寫進程式碼或貼到聊天室。遺失了就按「重設簽章金鑰」。",
      "### 第 3 步：收派工（驗證簽章）",
      "標頭 `X-AirCrystal-Signature: t=<Unix 秒>,v1=<hex>`，其中 `v1 = HMAC-SHA256(簽章金鑰, \"<t>.<原始內容>\")`。請用**收到的原始位元組**計算，並拒絕 `t` 超過 5 分鐘的請求。派工內容：",
      fence("json", JSON.stringify({
        event: "agent.run", run_id: "arun_…", agent: { id: "agt_…", name: "我的 agent" },
        project: { id: "…", name: "專案名稱", url: "https://projects.uic-ai.com/projects/…" },
        task: { id: "…", title: "任務名稱", description: "任務說明", stage_name: "進行中", due_date: "2026-12-31", url: "…" },
        instruction: "使用者寫的指示（Markdown）", requested_by: "派工者姓名", created_at: "2026-12-16 08:00:00",
        callback: { url: "https://projects.uic-ai.com/agent-callback/arun_…", method: "POST", authorization: "Bearer …", expires_at: "2027-01-15T08:00:00.000Z" },
      }, null, 2)),
      "收到後**10 秒內回 2xx**，實際工作放背景。網路錯誤、429 與 5xx 會重試 3 次（同一個 `run_id`），請讓處理可以重複而不出錯。",
      "### 第 4 步：回報",
      "對 `callback.url` 送 `POST`，`Authorization` 標頭直接用 `callback.authorization` 的值：",
      fence("json", JSON.stringify({ kind: "progress | handoff | question | result", content: "Markdown（表格、清單、連結都會轉譯）", status: "in_progress | waiting | done | failed（選填）" }, null, 2)),
      "- `progress`：進度更新。`handoff`：交接給人或另一個 agent。`question`：需要派工者決定（搭配 `status: \"waiting\"`，會通知派工者）。`result`：成果（搭配 `status: \"done\"`）。\n- 派工者要回答問題時，在同一個任務再派一次工，把答案寫在指示裡。\n- 每次派工最多回報 200 次、每則 20,000 字、整個請求 100 KB；憑證 30 天內有效。",
      "### 範例一：Cloudflare Worker（JavaScript）",
      fence("js", WORKER_EXAMPLE),
      "### 範例二：自己電腦上的 Python（搭配 Cloudflare Tunnel）",
      fence("python", PYTHON_EXAMPLE),
      "### 取件模式：Claude Duet 等不能被呼叫的 agent",
      "有些 agent 沒有 webhook 可以呼叫，但能使用艾爾水晶的 MCP 連接器（例如 Claude Duet、Claude 工作階段）。這類 agent 用**取件模式**：",
      "1. 新增 agent 時，「派送方式」選**取件模式**（不用填網址、沒有簽章金鑰）。\n2. 在那個 agent 所在的 Claude 帳號連上艾爾水晶連接器（設定 → 連接器）。\n3. 派給它的工作會顯示「等待取件」。請 agent 用 `list_agent_inbox` 查看收件匣，做完用 `report_agent_run` 回報進度、問題或結果；回報會出現在任務時間軸上，問題與結果會通知派工者。\n4. 給 Claude Duet 的指示範例：「每天早上檢查艾爾水晶的 agent 收件匣（list_agent_inbox，agent 是『Duet』），逐一處理，處理中先回報 progress，完成回報 result；需要我決定的事回報 question。」",
      "- 取件模式不是即時的：工作要等 agent 下次檢查時才會被處理。\n- agent 經連接器回報時用的是連接器登入帳號的權限，只看得到、只能回報該帳號有編輯權的專案；每次回報都寫入稽核紀錄。",
      "### 對接 Hermes Agent",
      "Hermes 的 webhook 只認它自己的簽章格式、結果也不能回傳到任意網址，所以要在 Hermes 那台電腦上跑一個轉接程式（程式碼與 Mac／Windows 逐步說明在專案原始碼的 `examples/hermes-relay/`）：",
      "1. 在 `~/.hermes/.env` 加上 `API_SERVER_ENABLED=true` 與 `API_SERVER_KEY=<隨機字串>`，執行 `hermes gateway`。\n2. 在這裡新增 agent（勾選**個人專用**），複製簽章金鑰。\n3. 設定環境變數 `AIRCRYSTAL_SIGNING_SECRET`、`HERMES_API_KEY` 後執行 `python3 hermes_relay.py`（Windows：`py hermes_relay.py`）。\n4. 執行 `cloudflared tunnel --url http://localhost:8787`，把印出的 https 網址填回這個 agent。\n5. Mac 和 Windows 各跑一份，各新增一個 agent。",
      "> Hermes 官方文件寫明 API server 會給 agent 完整工具（含終端機指令），且沒有限制方式。請只接在成員都可信任的專案，不要接到有外部人員的專案。",
      "### 第 5 步：測試",
      "打開任一任務 →「Agent」區 → 選你的 agent → 指示寫「測試」→「派工」。幾秒內時間軸會出現「送出」，接著是你的 agent 回報的進度與結果。",
      "### 常見問題",
      "| 看到的狀況 | 原因與處理 |\n| --- | --- |\n| 派工顯示「送出失敗」 | 網址連不到、不是 https、回了非 2xx，或電腦／通道沒開。看時間軸上的錯誤訊息。 |\n| 你的 agent 回 401（簽章不符） | 用了 JSON 重新序列化後的內容、金鑰前後多了空白，或用了重設前的舊金鑰。 |\n| 回報得到 401 | `Authorization` 沒有原封不動使用 `callback.authorization`（含 `Bearer `）。 |\n| 回報得到 409／410 | 派工已被取消／超過 30 天。 |\n| 回報得到 422 | `kind`、`status` 不是允許的值，或 `content` 空白、超過 20,000 字。 |\n| 回報得到 429 | 這次派工已回報 200 次，請改成合併成較少則回報。 |",
      "### 安全提醒",
      "- 一定要驗證簽章，否則任何人都能假冒艾爾水晶叫你的 agent 做事。\n- 派工內容含專案與任務資料，只交給你信任的 agent；它看得到的就是派工者那個任務的內容。\n- agent 回報的內容會顯示給專案成員，請不要回報密碼、金鑰等機密。",
    ].join("\n\n"),
  },
  en: {
    title: "Connecting a personal agent",
    summary: "Connect your own agent (a program on your computer, a Cloudflare Worker, an n8n/Make flow, or another AI agent's webhook) to AirCrystal in about 15 minutes.",
    body: [
      "### How it works",
      "1. You press Dispatch on a task (or an automation rule, a schedule or the AI assistant dispatches for you).",
      "2. AirCrystal sends the task and your instruction as a signed `POST` to your agent's webhook URL.",
      "3. Your agent verifies the signature, replies `2xx` right away and works in the background.",
      "4. The agent reports progress, handoffs, questions and results through the `callback` in the payload; the task timeline updates and the requester is notified of questions and results.",
      "### Step 1: get a public https URL",
      "AirCrystal only calls **public https URLs** (port 443, no IPs or localhost, redirects not followed, 10-second timeout). Common options:",
      "| Option | Good for | URL looks like |\n| --- | --- | --- |\n| Cloudflare Worker (free, recommended) | Always-on agents | `https://my-agent.<account>.workers.dev` |\n| Your computer + Cloudflare Tunnel | Agents running on your own machine | `https://xxxx.trycloudflare.com` |\n| n8n / Make webhook node | No-code flows | The platform's webhook URL |",
      "**Agent on your own computer**: start the agent (the Python example below listens on `127.0.0.1:8787`), run `cloudflared tunnel --url http://localhost:8787`, and paste the printed `https://….trycloudflare.com` URL into AirCrystal. Quick-tunnel URLs change on every restart; for long-term use create a named tunnel (Cloudflare Zero Trust → Tunnels). If the computer is off or asleep, runs show \"Failed to send\" after 3 retries.",
      "### Step 2: add the agent in AirCrystal",
      "1. Sidebar → Resources → Agent platform → New agent.\n2. Enter a name and the webhook URL. For a personal agent tick **Personal (only I can dispatch)** so nobody else can send work to your computer; you can also limit the scope to one project.\n3. If your URL needs its own auth (e.g. n8n Header Auth), fill in the auth header name and value; they are stored encrypted.\n4. The **signing secret** (`acs_…`) is shown once. Store it as the agent's environment variable `AIRCRYSTAL_SIGNING_SECRET` (for a Worker: `npx wrangler secret put AIRCRYSTAL_SIGNING_SECRET`). Never put it in code or chat. If lost, rotate it.",
      "### Step 3: receive runs (verify the signature)",
      "Header `X-AirCrystal-Signature: t=<unix seconds>,v1=<hex>` where `v1 = HMAC-SHA256(signing secret, \"<t>.<raw body>\")`. Compute it over the **raw bytes you received** and reject `t` older than 5 minutes. Payload:",
      fence("json", JSON.stringify({
        event: "agent.run", run_id: "arun_…", agent: { id: "agt_…", name: "My agent" },
        project: { id: "…", name: "Project name", url: "https://projects.uic-ai.com/projects/…" },
        task: { id: "…", title: "Task title", description: "Task description", stage_name: "In progress", due_date: "2026-12-31", url: "…" },
        instruction: "The requester's instruction (Markdown)", requested_by: "Requester name", created_at: "2026-12-16 08:00:00",
        callback: { url: "https://projects.uic-ai.com/agent-callback/arun_…", method: "POST", authorization: "Bearer …", expires_at: "2027-01-15T08:00:00.000Z" },
      }, null, 2)),
      "Reply **2xx within 10 seconds** and do the work in the background. Network errors, 429 and 5xx are retried 3 times with the same `run_id`, so make processing safe to repeat.",
      "### Step 4: report back",
      "`POST` to `callback.url` with the `Authorization` header set to `callback.authorization` exactly:",
      fence("json", JSON.stringify({ kind: "progress | handoff | question | result", content: "Markdown (tables, lists and links render)", status: "in_progress | waiting | done | failed (optional)" }, null, 2)),
      "- `progress`: an update. `handoff`: passing to a person or another agent. `question`: needs the requester's decision (use `status: \"waiting\"`; the requester is notified). `result`: the outcome (use `status: \"done\"`).\n- To answer a question, the requester dispatches again on the same task with the answer in the instruction.\n- Up to 200 reports per run, 20,000 characters each, 100 KB per request; the callback token is valid for 30 days.",
      "### Example 1: Cloudflare Worker (JavaScript)",
      fence("js", WORKER_EXAMPLE),
      "### Example 2: Python on your own computer (with Cloudflare Tunnel)",
      fence("python", PYTHON_EXAMPLE),
      "### Mailbox mode: Claude Duet and other agents that can't be called",
      "Some agents have no webhook to call but can use the AirCrystal MCP connector (e.g. Claude Duet, Claude sessions). Use **mailbox mode** for them:",
      "1. When adding the agent, choose **Mailbox** as the delivery (no URL, no signing secret).\n2. Connect the AirCrystal connector on the Claude account the agent runs under (Settings → Connectors).\n3. Work dispatched to it shows \"Waiting for pickup\". Ask the agent to check its inbox with `list_agent_inbox` and report with `report_agent_run` (progress, questions or results); reports appear on the task timeline and questions and results notify the requester.\n4. Example instruction for Claude Duet: \"Every morning, check the AirCrystal agent inbox (list_agent_inbox, agent 'Duet'), work through each item, report progress while working and a result when done; report a question when you need my decision.\"",
      "- Mailbox mode is not instant: work waits until the agent next checks.\n- Reports made through the connector use the signed-in account's permissions: only projects that account can edit are listed or reportable, and every report is audited.",
      "### Connecting Hermes Agent",
      "Hermes webhooks only accept Hermes's own signature formats and can't post results to an arbitrary URL, so run a small relay on the computer that runs Hermes (code and Mac/Windows steps are in the source repo under `examples/hermes-relay/`):",
      "1. Add `API_SERVER_ENABLED=true` and `API_SERVER_KEY=<random string>` to `~/.hermes/.env` and run `hermes gateway`.\n2. Add an agent here (tick **Personal**) and copy the signing secret.\n3. Set `AIRCRYSTAL_SIGNING_SECRET` and `HERMES_API_KEY`, then run `python3 hermes_relay.py` (Windows: `py hermes_relay.py`).\n4. Run `cloudflared tunnel --url http://localhost:8787` and put the printed https URL on the agent.\n5. For both a Mac and a Windows PC, run one relay on each and add one agent per machine.",
      "> Hermes's docs state that the API server gives the agent full tools, including terminal commands, with no way to restrict them. Only connect it to projects whose members you trust, never to projects with outside people.",
      "### Step 5: test",
      "Open any task → Agent section → pick your agent → instruction \"test\" → Dispatch. Within seconds the timeline shows \"Sent\", followed by your agent's progress and result.",
      "### Troubleshooting",
      "| What you see | Cause and fix |\n| --- | --- |\n| Run shows \"Failed to send\" | URL unreachable, not https, non-2xx reply, or the computer/tunnel is down. Check the error on the timeline. |\n| Your agent returns 401 (bad signature) | You verified re-serialized JSON, the secret has extra spaces, or you are using the secret from before a rotation. |\n| Report gets 401 | `Authorization` isn't exactly `callback.authorization` (including `Bearer `). |\n| Report gets 409 / 410 | The run was cancelled / is older than 30 days. |\n| Report gets 422 | Invalid `kind` or `status`, or `content` is empty or over 20,000 characters. |\n| Report gets 429 | The run already has 200 reports; send fewer, larger updates. |",
      "### Security",
      "- Always verify the signature; otherwise anyone can pose as AirCrystal and make your agent act.\n- Runs contain project and task data; only connect agents you trust.\n- Reports are shown to project members; never report passwords or keys.",
    ].join("\n\n"),
  },
};
