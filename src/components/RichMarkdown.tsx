import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * 法規動態「重點」的完整 Markdown 轉譯：標題、清單（含巢狀）、粗體、表格、引言、程式碼、連結。
 * 內容常是 AI 或同仁從公告整理後貼上的 Markdown，原本的簡易轉譯只認粗體與條列，連結與表格會照原文顯示。
 *
 * 安全：react-markdown 不轉譯原始 HTML（<script>、<img onerror> 等一律當文字），
 * 連結只放行 http(s) 與 mailto，其餘（javascript: 等）變成不可點的純文字。
 */
const SAFE_LINK = /^(https?:|mailto:)/i;

function safeUrl(url: string): string {
  const cleaned = defaultUrlTransform(url);
  return SAFE_LINK.test(cleaned) ? cleaned : "";
}

const components: Components = {
  h1: ({ children }) => <h2 className="pt-3 text-lg font-bold text-star">{children}</h2>,
  h2: ({ children }) => <h3 className="pt-3 text-base font-bold text-star">{children}</h3>,
  h3: ({ children }) => <h4 className="pt-2 font-semibold text-star">{children}</h4>,
  h4: ({ children }) => <h5 className="pt-2 font-semibold text-star">{children}</h5>,
  p: ({ children }) => <p>{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-star">{children}</strong>,
  ul: ({ children }) => <ul className="list-disc space-y-1 pl-5 marker:text-star-dim">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal space-y-1 pl-5 marker:text-star-dim">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5">{children}</li>,
  a: ({ href, children }) => href
    ? <a className="text-psi underline underline-offset-2 hover:text-star" href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <span>{children}</span>,
  blockquote: ({ children }) => <blockquote className="border-l-2 border-gold-dim pl-3 text-star-dim">{children}</blockquote>,
  hr: () => <hr className="my-3 border-nexus-line" />,
  // 表格可能比手機螢幕寬：外層自己橫向捲動，不把整頁撐開。
  table: ({ children }) => <div className="overflow-x-auto"><table className="w-full border-collapse text-left text-sm">{children}</table></div>,
  th: ({ children }) => <th className="border border-nexus-line bg-void px-2 py-1 font-semibold text-star">{children}</th>,
  td: ({ children }) => <td className="border border-nexus-line px-2 py-1 align-top">{children}</td>,
  code: ({ children }) => <code className="rounded bg-void px-1 py-0.5 font-mono text-[0.85em]">{children}</code>,
  pre: ({ children }) => <pre className="overflow-x-auto rounded-card bg-void p-3 text-xs">{children}</pre>,
  img: ({ alt }) => <span>{alt}</span>,
};

export default function RichMarkdown({ content, className = "space-y-2 text-sm leading-7" }: { content: string; className?: string }) {
  return <div className={`break-words ${className}`}>
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={safeUrl} skipHtml>{content}</ReactMarkdown>
  </div>;
}
