-- 專案的呈現：例行作業與有終點的專案分開、用階段取代百分比、每週寄一頁摘要。只加欄位，不重建資料表。

-- 例行作業（沒有終點，例如 GMP 維持、一般事務）：主管版面平常收起來，也不提醒「專案停滯」。
ALTER TABLE projects ADD COLUMN routine INTEGER NOT NULL DEFAULT 0 CHECK (routine IN (0,1));
-- 查驗登記、展延這類案子目前走到哪一步；不適用的專案留空。
ALTER TABLE projects ADD COLUMN phase TEXT CHECK (phase IN ('preparing','submitted','reviewing','supplement','approved'));
ALTER TABLE projects ADD COLUMN phase_at TEXT;
-- 結論的文字真的改過的時間（headline_at 是最後確認時間，按「仍然正確」也會更新），「近 7 天的變化」用。
ALTER TABLE projects ADD COLUMN headline_changed_at TEXT;
UPDATE projects SET headline_changed_at=headline_at WHERE headline IS NOT NULL;

-- 標成「已完成」的時間（封存的時間是既有的 archived_at），「近 7 天的變化」用。
ALTER TABLE projects ADD COLUMN completed_at TEXT;
-- 清單要判斷專案有沒有待辦，沒有索引的話每個專案都要掃整張表。
CREATE INDEX idx_todos_project ON todos(project_id) WHERE project_id IS NOT NULL;

-- 每週一寄的一頁專案摘要，預設不寄；和一般通知信分開訂閱與取消。
ALTER TABLE users ADD COLUMN weekly_brief INTEGER NOT NULL DEFAULT 0 CHECK (weekly_brief IN (0,1));
-- 最近一次寄出的台北日期，排程重跑時不會重複寄。
ALTER TABLE users ADD COLUMN weekly_brief_sent_on TEXT;
