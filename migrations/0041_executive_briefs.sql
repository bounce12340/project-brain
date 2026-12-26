-- 主管摘要：主管點開儀表板與法規清單時，不必展開就看得到結論。只加欄位，不重建資料表。

-- 專案：一句結論與需要主管決定的事。沒有填的專案在儀表板上照常顯示，只是標示「尚未填寫結論」。
ALTER TABLE projects ADD COLUMN headline TEXT;
ALTER TABLE projects ADD COLUMN decision_needed TEXT;
ALTER TABLE projects ADD COLUMN headline_at TEXT;
-- 「需要主管決定的事」最後一次有人寫下或確認的時間；放太久沒再確認時提醒負責人。
ALTER TABLE projects ADD COLUMN decision_at TEXT;

-- 自動化規則寫的進度紀錄（可能是使用者自訂的文字，從內容看不出來），判斷結論是否過期時不算有人寫了新進度。
ALTER TABLE progress_updates ADD COLUMN automated INTEGER NOT NULL DEFAULT 0;

-- 法規動態：白話標題、分級、對公司的影響、要做的事。
-- brief_confirmed=0 是 AI 起草、還沒有人確認過的內容，只有法規維護者看得到。
ALTER TABLE reg_entries ADD COLUMN brief_title TEXT;
ALTER TABLE reg_entries ADD COLUMN impact_level TEXT CHECK (impact_level IN ('action','watch','info'));
ALTER TABLE reg_entries ADD COLUMN brief_impact TEXT;
ALTER TABLE reg_entries ADD COLUMN brief_action TEXT;
ALTER TABLE reg_entries ADD COLUMN brief_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (brief_confirmed IN (0,1));
-- 排程起草的時間；AI 回的格式不對也會記，免得同一則每 10 分鐘重試一次。
ALTER TABLE reg_entries ADD COLUMN brief_drafted_at TEXT;
-- 排程最近一次嘗試起草的時間：AI 每次都拒絕的那一則會排到後面，不會擋住其他則。
ALTER TABLE reg_entries ADD COLUMN brief_attempted_at TEXT;
-- 摘要確認之後原文又改過：摘要照常顯示但標示待確認，維護者再存一次就清掉。
ALTER TABLE reg_entries ADD COLUMN brief_stale_at TEXT;
CREATE INDEX idx_reg_entries_brief ON reg_entries(company_id, status, brief_confirmed, impact_level);

-- 法規影響到哪些專案。
CREATE TABLE reg_entry_projects (
  entry_id TEXT NOT NULL REFERENCES reg_entries(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (entry_id, project_id)
);
CREATE INDEX idx_reg_entry_projects_project ON reg_entry_projects(project_id);
