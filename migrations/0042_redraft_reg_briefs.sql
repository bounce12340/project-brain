-- 起草的指示改過（分級太鬆、正式公告被寫成草案）：還沒有人確認過的 AI 草稿重新起草一次。
-- 確認過的摘要不動；舊草稿在新的寫好之前照常留著，只有法規維護者看得到。
UPDATE reg_entries SET brief_drafted_at=NULL, brief_attempted_at=NULL WHERE brief_confirmed=0 AND brief_drafted_at IS NOT NULL;
