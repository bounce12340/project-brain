-- Agent 平台第二階段：自動化規則可以「呼叫 agent」，任務可以排程定期派工。

-- 自動化規則：action_type 的 CHECK 要加上 call_agent，欄位層級的 CHECK 只能重建表格修改。
-- 沒有其他表參照 automation_rules，用原表名重建再放回資料。
CREATE TABLE automation_rules_backup AS SELECT * FROM automation_rules;
DROP TABLE automation_rules;
CREATE TABLE automation_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('task_done','task_moved_to_stage','milestone_done','progress_reached')),
  trigger_param TEXT,
  action_type TEXT NOT NULL CHECK (action_type IN ('notify_user','assign_task_to','create_todo_for','log_update','call_agent')),
  action_param_user TEXT REFERENCES users(id) ON DELETE SET NULL,
  action_param_text TEXT,
  -- call_agent：要呼叫的 agent；agent 被刪除時規則保留但不再動作。
  action_param_agent TEXT REFERENCES agent_connections(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO automation_rules (id,project_id,name,trigger_type,trigger_param,action_type,action_param_user,action_param_text,enabled,created_by,created_at)
SELECT id,project_id,name,trigger_type,trigger_param,action_type,action_param_user,action_param_text,enabled,created_by,created_at FROM automation_rules_backup;
DROP TABLE automation_rules_backup;
CREATE INDEX idx_automation_project_enabled ON automation_rules(project_id, enabled);

-- 任務上的排程派工：每天／每週／每月固定時間（台北時間）派工給 agent。
CREATE TABLE agent_schedules (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES agent_connections(id) ON DELETE CASCADE,
  instruction TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  weekday INTEGER CHECK (weekday BETWEEN 0 AND 6),
  month_day INTEGER CHECK (month_day BETWEEN 1 AND 28),
  time_of_day TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_agent_schedules_due ON agent_schedules(enabled, next_run_at);
CREATE INDEX idx_agent_schedules_task ON agent_schedules(task_id);
