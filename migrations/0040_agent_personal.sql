-- Agent 平台「個人專用」：personal=1 時只有建立者本人能派工給這個 agent（手動、自動化規則、排程、AI 小幫手、取件都一樣），
-- 範圍是建立者有編輯權的專案；其他人看不到它。只加欄位，不重建 agent_connections。
ALTER TABLE agent_connections ADD COLUMN personal INTEGER NOT NULL DEFAULT 0 CHECK (personal IN (0,1));
