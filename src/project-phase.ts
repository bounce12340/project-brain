/** 查驗登記、展延這類案子的階段（前後端共用）。補件之後通常會回到審查，所以只標「目前在哪一步」，不算百分比。 */
export const PROJECT_PHASES = ["preparing", "submitted", "reviewing", "supplement", "approved"] as const;
export type ProjectPhase = typeof PROJECT_PHASES[number];
export const PHASE_LABEL: Record<"zh" | "en", Record<ProjectPhase, string>> = {
  zh: { preparing: "準備", submitted: "送件", reviewing: "審查", supplement: "補件", approved: "核准" },
  en: { preparing: "Preparing", submitted: "Submitted", reviewing: "Under review", supplement: "Deficiency", approved: "Approved" },
};
export const isPhase = (value: unknown): value is ProjectPhase => (PROJECT_PHASES as readonly unknown[]).includes(value);
