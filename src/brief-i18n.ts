/** 主管摘要（儀表板、法規重點、整理頁）的文字，依介面語言切換。 */
export const BRIEF_TEXT = {
  zh: {
    viewBrief: "主管摘要", viewFull: "完整清單", viewLabel: "儀表板顯示方式", description: "先看需要你決定與需要注意的，其他照計畫進行。",
    decisions: "需要您決定", noDecisions: "目前沒有需要您決定的事。",
    section: { attention: "需要注意", ongoing: "進行中", quiet: "超過 {days} 天沒更新", paused: "暫停", done: "已完成" } as Record<string, string>,
    noAttention: "目前沒有標為有風險或落後的專案。", count: "{count} 案", show: "展開", hide: "收起",
    noHeadline: "尚未填寫結論", next: "下一關鍵", target: "目標", overdue: "已逾期", progress: "進度 {value}%", children: "含 {count} 個子專案", noLight: "未標燈號",
    nextSteps: "接下來", noNextSteps: "沒有排定下一步。", details: "看細節（進度紀錄與歷程）", open: "開啟專案", regulations: "需行動的法規", moreRegulations: "看全部法規重點", organize: "整理主管摘要",
    cardTitle: "主管摘要", cardHint: "主管在儀表板看到的就是這一句。", headline: "一句結論", headlinePlaceholder: "例如：展延時程仍來得及，但原廠文件會延後", decision: "需要主管決定的事（沒有就留空）", decisionPlaceholder: "例如：是否同意加購一批對照品",
    light: "狀態燈號", edit: "編輯", fill: "填寫", draft: "AI 起草", drafting: "起草中…", save: "確認並儲存", saving: "儲存中…", saved: "已儲存", cancel: "取消", outdated: "專案在這句結論之後又有新進度，請確認是否還正確。", updatedOn: "{date} 更新",
    failed: "操作失敗，請稍後再試", tooLong: "超過 {limit} 字，請縮短；細節寫在進度紀錄裡。",
    pageTitle: "整理主管摘要", pageDescription: "主管只看這裡確認過的內容。AI 先起草，你改不對的地方再按確認。",
    tabProjects: "專案（{count}）", tabRegulations: "法規（{count}）", draftAll: "AI 起草全部未填的（{count}）", draftingAll: "起草中 {done}/{total}", stop: "停止",
    projectsDone: "所有進行中的專案都有結論了。", regulationsDone: "最近一年的法規都確認過了。", needHeadline: "還沒有結論", hasUpdate: "有新進度，待確認", ready: "已有結論", showReady: "也顯示已有結論的（{count}）",
    keyTab: "重點", allTab: "全部", keyEmpty: "最近一年沒有標為需行動或需留意的法規。", keyIntro: "只列最近一年需行動與需留意的，其他在「全部」。",
    level: { action: "需行動", watch: "需留意", info: "僅供參考" } as Record<string, string>,
    impact: "影響", action: "要做", related: "相關專案", official: "公文名稱", regDetails: "看細節（完整整理）", source: "開啟來源網址", unconfirmed: "AI 草稿，尚未確認（只有維護者看得到）",
    briefTitle: "白話標題", briefTitlePlaceholder: "例如：西藥審查費 12/1 起調漲", impactLabel: "對我們的影響", impactPlaceholder: "例如：一次變更超過一項適應症，規費升為 50 萬", actionLabel: "要做的事（沒有就留空）", actionPlaceholder: "例如：更新明年規費預算",
    levelLabel: "分級", addProject: "加入相關專案…", removeProject: "移除 {name}", pending: "主管摘要待確認 {count}", confirmApproveHint: "按「核准」會一併確認這份摘要。", redraft: "AI 重寫", readOriginal: "看原始重點",
  },
  en: {
    viewBrief: "Executive brief", viewFull: "Full list", viewLabel: "Dashboard view", description: "Decisions and issues first; everything else is on plan.",
    decisions: "Needs your decision", noDecisions: "Nothing needs your decision right now.",
    section: { attention: "Needs attention", ongoing: "In progress", quiet: "No update for over {days} days", paused: "Paused", done: "Completed" } as Record<string, string>,
    noAttention: "No project is marked at risk or off track.", count: "{count} project(s)", show: "Show", hide: "Hide",
    noHeadline: "No conclusion yet", next: "Next key date", target: "Target", overdue: "overdue", progress: "{value}% done", children: "{count} sub-projects", noLight: "No status light",
    nextSteps: "Next steps", noNextSteps: "No next step is scheduled.", details: "Details (updates and history)", open: "Open project", regulations: "Regulations needing action", moreRegulations: "All key regulations", organize: "Prepare briefs",
    cardTitle: "Executive brief", cardHint: "This is the line managers see on the dashboard.", headline: "One-line conclusion", headlinePlaceholder: "e.g. Renewal is still on schedule, but the manufacturer's documents will be late", decision: "Decision needed from management (leave blank if none)", decisionPlaceholder: "e.g. Approve buying one more batch of reference product",
    light: "Status light", edit: "Edit", fill: "Fill in", draft: "Draft with AI", drafting: "Drafting…", save: "Confirm and save", saving: "Saving…", saved: "Saved", cancel: "Cancel", outdated: "The project has moved since this was written. Check that it still holds.", updatedOn: "Updated {date}",
    failed: "Something went wrong. Please try again.", tooLong: "Over {limit} characters. Shorten it and keep the details in progress updates.",
    pageTitle: "Prepare executive briefs", pageDescription: "Managers see only what is confirmed here. AI drafts first; fix what is wrong and confirm.",
    tabProjects: "Projects ({count})", tabRegulations: "Regulations ({count})", draftAll: "Draft all missing with AI ({count})", draftingAll: "Drafting {done}/{total}", stop: "Stop",
    projectsDone: "Every ongoing project has a conclusion.", regulationsDone: "All regulations from the past year are confirmed.", needHeadline: "No conclusion yet", hasUpdate: "New progress, please check", ready: "Has a conclusion", showReady: "Also show projects with a conclusion ({count})",
    keyTab: "Key items", allTab: "All", keyEmpty: "Nothing from the past year is marked as needing action or attention.", keyIntro: "Items from the past year that need action or attention. Everything else is under All.",
    level: { action: "Action needed", watch: "Keep an eye on", info: "For reference" } as Record<string, string>,
    impact: "Impact", action: "To do", related: "Related projects", official: "Official title", regDetails: "Details (full summary)", source: "Open source", unconfirmed: "AI draft, not confirmed (only maintainers see this)",
    briefTitle: "Plain title", briefTitlePlaceholder: "e.g. Drug review fees rise from 1 December", impactLabel: "Impact on us", impactPlaceholder: "e.g. Changing more than one indication now costs NT$500,000", actionLabel: "What to do (leave blank if none)", actionPlaceholder: "e.g. Update next year's fee budget",
    levelLabel: "Level", addProject: "Add a related project…", removeProject: "Remove {name}", pending: "{count} brief(s) to confirm", confirmApproveHint: "Approving also confirms this brief.", redraft: "Redraft with AI", readOriginal: "Read the original key points",
  },
};
export type BriefText = typeof BRIEF_TEXT.zh;
/** 套入 {count} 之類的值。 */
export const fill = (template: string, values: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] === undefined ? match : String(values[key]));
