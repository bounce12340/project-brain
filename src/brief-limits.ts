/** 主管摘要的字數上限（前後端共用）。短是重點：超過就代表該放進細節。 */
export const BRIEF_LIMITS = { headline: 60, decision_needed: 100, brief_title: 60, brief_impact: 120, brief_action: 80 } as const;
export type BriefField = keyof typeof BRIEF_LIMITS;
export const IMPACT_LEVELS = ["action", "watch", "info"] as const;
export type ImpactLevel = typeof IMPACT_LEVELS[number];
/** 「重點」清單只列這段時間內公告的法規，更早的在「全部」裡找。 */
export const REG_KEY_MONTHS = 12;
