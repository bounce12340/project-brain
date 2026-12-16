-- Agent 平台「取件模式」：不能被 webhook 呼叫的 agent（例如 Claude Duet 等只會用 MCP 連接器的 agent）
-- 派給它的工作放在收件匣，由 agent 經艾爾水晶連接器（list_agent_inbox／report_agent_run）自己取件、回報。
-- 只加欄位、不重建 agent_connections：重建會觸發參照它的排程（CASCADE）與規則（SET NULL）。
ALTER TABLE agent_connections ADD COLUMN delivery TEXT NOT NULL DEFAULT 'webhook' CHECK (delivery IN ('webhook','mailbox'));
CREATE INDEX idx_agent_runs_connection_status ON agent_runs(connection_id, status);
