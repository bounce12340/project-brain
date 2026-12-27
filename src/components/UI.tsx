import type { ReactNode } from "react";
import { translateBackendError } from "../i18n/errors";
import { BRIEF_TEXT } from "../brief-i18n";
import { useLang, useT } from "../i18n/LangContext";
import { markdownBlocks } from "../markdown";
import { HEALTH_LEVELS, HEALTH_STALE_DAYS, healthState, type Health } from "../project-health";

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: string; actions?: ReactNode }) {
  return <div className="mb-6 flex flex-wrap items-start justify-between gap-3"><div><h1 className="text-2xl font-bold text-gold-bright">{title}</h1>{description && <p className="mt-1 text-sm text-star-dim">{description}</p>}</div>{actions}</div>;
}

/** known=false：自動進度但還沒拆任務，0% 會被看成「沒做」，改寫成文字。 */
export function ProgressBar({ value, known = true }: { value: number; known?: boolean }) {
  const { lang } = useLang();
  if (!known) return <span className="block text-sm text-star-dim">{BRIEF_TEXT[lang].noTasks}</span>;
  return <div className="flex items-center gap-3"><div className="energy-track"><div className={`energy-fill ${value >= 100 ? "is-complete" : ""}`} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div><span className="w-10 text-right text-sm font-semibold text-star">{value}%</span></div>;
}

export function Empty({ children }: { children: ReactNode }) { return <div className="empty-state">{children}</div>; }
export function ErrorBox({ message }: { message: string }) { const t = useT(); return <div className="mb-4 rounded-card border border-danger bg-void p-3 text-sm text-danger">{translateBackendError(message, t)}</div>; }
export function Loading() { const t = useT(); return <div className="py-20 text-center text-star-dim">{t("common.loading")}</div>; }

/** 專案狀態蓋成章：進行中是墨色、暫停琥珀、完成綠、歸檔淡墨。 */
export function StatusStamp({ status }: { status: "active" | "paused" | "done" | "archived" }) {
  const t = useT();
  const tone = { active: "stamp-ink", paused: "stamp-amber", done: "stamp-green", archived: "stamp-faint" }[status];
  return <span className={`stamp ${tone}`}>{t(`status.${status}`)}</span>;
}

export function RiskBadge({ level }: { level?: string | null }) {
  const t = useT();
  // 還沒分析就不蓋章——章代表有結論。
  if (!level) return <span className="text-xs text-star-dim">{t("risk.unanalyzed")}</span>;
  const style = level === "high" ? "risk-high" : level === "medium" ? "risk-medium" : "risk-low";
  const label = level === "high" ? t("risk.high") : level === "medium" ? t("risk.medium") : t("risk.low");
  return <span className={style}>{label}</span>;
}

const HEALTH_DOT: Record<Health, string> = { on_track: "bg-ok", at_risk: "bg-warn", off_track: "bg-danger" };
const HEALTH_TEXT: Record<Health, string> = { on_track: "text-ok", at_risk: "text-warn", off_track: "text-danger" };
export const HEALTH_KEY = { on_track: "health.onTrack", at_risk: "health.atRisk", off_track: "health.offTrack" } as const;

/**
 * 狀態燈號：圓點＋文字（不只靠顏色）。沒標示過就不顯示；超過兩週沒再標示改成灰色「待更新」，
 * 滑過去看得到上次的燈號與日期。fresh 用在進度紀錄本身——那是當時的判斷，不會過期。
 */
export function HealthBadge({ health, at, fresh = false, className = "" }: { health?: string | null; at?: string | null; fresh?: boolean; className?: string }) {
  const t = useT();
  const state = healthState(health, at);
  if (!state.level) return null;
  const label = t(HEALTH_KEY[state.level]);
  const stale = state.stale && !fresh;
  const date = state.since?.slice(0, 10) ?? "";
  return <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold ${stale ? "text-star-dim" : HEALTH_TEXT[state.level]} ${className}`}
    title={stale ? t("health.staleTitle", { label, date, days: HEALTH_STALE_DAYS }) : date ? t("health.sinceTitle", { label, date }) : label}>
    <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${stale ? "bg-star-dim" : HEALTH_DOT[state.level]}`} />
    {stale ? t("health.stale") : label}
  </span>;
}

/** 發進度時選燈號；再點一次同一個就取消。 */
export function HealthPicker({ value, onChange, disabled = false }: { value: Health | null; onChange(value: Health | null): void; disabled?: boolean }) {
  const t = useT();
  return <div role="radiogroup" aria-label={t("health.pick")} className="flex flex-wrap gap-2">
    {HEALTH_LEVELS.map((level) => <button key={level} type="button" role="radio" aria-checked={value === level} disabled={disabled}
      className={`inline-flex items-center gap-1.5 rounded-control border px-3 py-1.5 text-sm ${value === level ? `border-current ${HEALTH_TEXT[level]} bg-nexus-raised font-semibold` : "border-nexus-line text-star-dim hover:text-star"}`}
      onClick={() => onChange(value === level ? null : level)}>
      <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${HEALTH_DOT[level]}`} />{t(HEALTH_KEY[level])}
    </button>)}
  </div>;
}

/**
 * 全站的長文字都用 Markdown 轉譯顯示：輸入時可以用 # 標題、- 項目、1. 編號、**粗體**，
 * 畫面上看到的是排好的格式，不會出現記號本身。
 */
export function Markdown({ content, className = "space-y-2 text-sm leading-6" }: { content: string; className?: string }) {
  const indent = (depth: number) => ({ paddingLeft: `${0.5 + depth * 1.25}rem` });
  return <div className={`break-words ${className}`}>{markdownBlocks(content).map((block, index) => {
    if (block.kind === "heading") {
      if (block.level === 3) return <h4 className="pt-2 font-semibold" key={index}>{inlineMarkdown(block.text)}</h4>;
      if (block.level === 2) return <h3 className="pt-3 text-base font-bold" key={index}>{inlineMarkdown(block.text)}</h3>;
      return <h2 className="pt-3 text-lg font-bold" key={index}>{inlineMarkdown(block.text)}</h2>;
    }
    if (block.kind === "bullet") return <div className="flex gap-2" style={indent(block.depth)} key={index}><span>{block.depth ? "◦" : "•"}</span><span>{inlineMarkdown(block.text)}</span></div>;
    if (block.kind === "numbered") return <div className="flex gap-2" style={indent(block.depth)} key={index}><span className="tabular-nums">{block.number}.</span><span>{inlineMarkdown(block.text)}</span></div>;
    return block.kind === "paragraph" ? <p key={index}>{inlineMarkdown(block.text)}</p> : <div className="h-1" key={index} />;
  })}</div>;
}

/** 只有一行的地方（摘要、建議、目標）：轉譯粗體，不分段。 */
export function MarkdownInline({ text }: { text: string }) {
  return <>{inlineMarkdown(text.replace(/^#{1,3} /, ""))}</>;
}

const FADE = "linear-gradient(to bottom, black 70%, transparent)";
/** 太長時先收起來的 Markdown：line-clamp 只對單一段落有效，這裡用固定高度加漸層淡出。 */
export function MarkdownPreview({ content, collapsed, className, maxHeight = "max-h-40" }: { content: string; collapsed: boolean; className?: string; maxHeight?: string }) {
  return <div className={collapsed ? `${maxHeight} overflow-hidden` : ""} style={collapsed ? { maskImage: FADE, WebkitMaskImage: FADE } : undefined}><Markdown content={content} className={className} /></div>;
}

function inlineMarkdown(value: string): ReactNode[] {
  return value.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, index) => part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : <span key={index}>{part}</span>);
}
