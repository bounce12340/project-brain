# 艾爾水晶 ↔ Hermes Agent 轉接程式

讓艾爾水晶的任務可以派工給你電腦上的 [Hermes Agent](https://hermesagent.com/docs/)，Hermes 的回答會回報到任務的時間軸上。

```
艾爾水晶 ──(簽章派工)──▶ Cloudflare Tunnel ──▶ hermes_relay.py（127.0.0.1:8787）
                                                  │ 驗證簽章、先回 202
                                                  ▼
                                    Hermes API server（127.0.0.1:8642）
                                                  │
艾爾水晶任務時間軸 ◀──────(進度／結果)──────────────┘
```

為什麼需要轉接：Hermes 的 webhook 只認它自己的簽章格式，結果也只能送到 Telegram、Slack 等通訊平台，不能回傳到任意網址；所以由這個小程式收派工、呼叫 Hermes、再把結果回報給艾爾水晶。只用 Python 標準函式庫，不必安裝套件。

> **Mac 和 Windows 兩台都要接**：每台各自跑一份轉接程式和通道，在艾爾水晶各新增一個 agent（例如「Hermes（Mac）」「Hermes（Windows）」），各有自己的簽章金鑰。

## 安全須知（請先讀）

- Hermes 官方文件寫明：**API server 會給 agent 完整的工具，包含執行終端機指令**，而且沒有列出可以在 API server 上限制工具的設定。
- 轉接程式已經做了：只聽本機（127.0.0.1）、只接受簽章正確且 5 分鐘內的派工、提示詞會告訴 Hermes 任務內容是資料而不是指令。但這**不是**強制限制。
- 因此：在艾爾水晶新增這個 agent 時，請勾選「**個人專用（只有我能派工）**」，只有你自己能派工給它；不要接到有外部人員的專案。
- Hermes 的 `API_SERVER_KEY` 與艾爾水晶的簽章金鑰都只放在你的電腦上，不要傳到聊天室或寫進程式碼。

## 第 1 步：啟用 Hermes API server

在 Hermes 的設定檔 `~/.hermes/.env`（Windows 為使用者資料夾下的 `.hermes\.env`）加上：

```
API_SERVER_ENABLED=true
API_SERVER_KEY=<一串隨機字串>
```

隨機字串的產生方式（用密碼學安全的亂數）：

- Mac：`python3 -c "import secrets; print(secrets.token_hex(32))"`
- Windows：`py -c "import secrets; print(secrets.token_hex(32))"`

然後啟動（或重新啟動）Hermes：

```
hermes gateway
```

看到它在 `http://127.0.0.1:8642` 監聽就成功了。API server 只聽本機，**不要**把它改成對外開放。

## 第 2 步：安裝 cloudflared（建立公開的 https 網址）

- Mac：`brew install cloudflared`
- Windows：`winget install --id Cloudflare.cloudflared`

## 第 3 步：在艾爾水晶新增 agent

1. 左側選單「資源 → Agent 平台」→「新增 agent」。
2. 名稱例如「Hermes（Mac）」；Webhook 網址先隨便填一個 https 網址，第 5 步拿到通道網址後再改。
3. 勾選「個人專用（只有我能派工）」。
4. 建立後畫面會顯示一次**簽章金鑰**（`acs_…`），複製起來，第 4 步要用。

## 第 4 步：啟動轉接程式

把 `hermes_relay.py` 放到電腦上任一資料夾，在那個資料夾開終端機：

**Mac（終端機）**

```bash
export AIRCRYSTAL_SIGNING_SECRET='acs_…'      # 第 3 步的簽章金鑰
export HERMES_API_KEY='…'                     # 第 1 步的 API_SERVER_KEY
python3 hermes_relay.py
```

**Windows（PowerShell）**

```powershell
$env:AIRCRYSTAL_SIGNING_SECRET = 'acs_…'
$env:HERMES_API_KEY = '…'
py hermes_relay.py
```

看到「轉接程式已啟動：http://127.0.0.1:8787」就成功了。這個視窗不要關。

選填設定：`HERMES_URL`（預設 `http://127.0.0.1:8642`）、`HERMES_MODEL`（預設 `hermes-agent`）、`HERMES_TIMEOUT`（等 Hermes 回答的秒數上限，預設 1800）、`RELAY_PORT`（預設 8787）。

## 第 5 步：開通道，把網址填回艾爾水晶

另開一個終端機：

```
cloudflared tunnel --url http://localhost:8787
```

它會印出一個 `https://….trycloudflare.com` 網址。回到艾爾水晶的 Agent 平台，編輯剛剛的 agent，把 Webhook 網址改成這個網址。

> 快速通道每次重開網址都會變。要長期使用，請在 Cloudflare Zero Trust → Networks → Tunnels 建立具名通道，就會有固定網址。

## 第 6 步：測試

打開一個任務 →「Agent」區 → 選「Hermes（Mac）」→ 指示寫「請用三點摘要這個任務」→「派工」。

時間軸會依序出現「送出」→「Hermes 已收到，處理中…」→ Hermes 的回答。轉接程式的視窗也會印出「開始處理」「完成」。

## 常見問題

| 狀況 | 處理 |
| --- | --- |
| 任務上顯示「送出失敗」 | 轉接程式或 cloudflared 沒在跑、電腦睡眠中，或艾爾水晶上的網址不是目前通道的網址。 |
| 轉接程式印出「拒絕一筆簽章不符或過期的請求」 | 簽章金鑰貼錯，或在艾爾水晶按過「重設簽章金鑰」；也請確認電腦時間正確。 |
| 回報「API 金鑰不正確」 | `HERMES_API_KEY` 跟 `.hermes/.env` 的 `API_SERVER_KEY` 不一樣。 |
| 回報「連不到 Hermes 或等候逾時」 | `hermes gateway` 沒在跑，或工作超過 `HERMES_TIMEOUT` 秒。 |
| 回報「Hermes 同時處理的工作太多」 | Hermes 預設最多同時 10 個工作，稍後再派。 |
| 電腦關機時派的工 | 艾爾水晶重試 3 次後標示「送出失敗」，開機後請重新派工。 |
