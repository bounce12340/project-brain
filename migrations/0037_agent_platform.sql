-- Agent 平台：艾爾水晶派工給外部 agent（webhook），agent 再把進度、交接、問題與結果回報到任務上。
-- 金鑰一律加密後才存（Worker secret AGENT_SECRET_KEY 為主金鑰）；回報憑證只存雜湊。

-- 可以被呼叫的 agent。project_id 為 NULL＝全公司共用（公司管理員建立）；有值＝該專案專用（專案負責人或管理員建立）。
CREATE TABLE agent_connections (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'webhook' CHECK (kind IN ('webhook')),
  endpoint_url TEXT NOT NULL,
  -- 對方要求的驗證標頭（例如 Authorization: Bearer …）；值加密存放，名稱可為 NULL（不送）。
  auth_header_name TEXT,
  auth_header_ciphertext TEXT,
  -- 簽章金鑰：每次派工都用它對內容做 HMAC-SHA256，對方可驗證確實來自艾爾水晶。
  signing_secret_ciphertext TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_agent_connections_company ON agent_connections(company_id, project_id);

-- 每一次派工。
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  connection_id TEXT REFERENCES agent_connections(id) ON DELETE SET NULL,
  connection_name TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual','rule','schedule','assistant')),
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','in_progress','waiting','done','cancelled')),
  callback_token_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT
);
CREATE INDEX idx_agent_runs_task ON agent_runs(task_id, created_at DESC);
CREATE INDEX idx_agent_runs_project ON agent_runs(project_id, created_at DESC);
CREATE INDEX idx_agent_runs_company ON agent_runs(company_id, created_at DESC);

-- 派工的時間軸：系統事件（送出、失敗）、agent 回報（進度、交接、問題、結果）、使用者操作（取消）。
CREATE TABLE agent_run_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('system','agent','user')),
  kind TEXT NOT NULL CHECK (kind IN ('dispatch','error','progress','handoff','question','result','status')),
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_agent_run_events_run ON agent_run_events(run_id, created_at);

-- 每家公司每天的派工次數（防止誤設的自動化或被濫用時無限呼叫外部服務）。
CREATE TABLE agent_usage (
  company_id TEXT NOT NULL REFERENCES companies(id),
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, day)
);
