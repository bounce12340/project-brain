import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import RichMarkdown from "../src/components/RichMarkdown";

const render = (content: string) => renderToStaticMarkup(createElement(RichMarkdown, { content }));

describe("法規重點的 Markdown 轉譯", () => {
  it("標題、粗體、條列（- 與 *）、巢狀清單、編號清單都轉成對應元素", () => {
    const html = render("## 一、核心精神\n\n- 適用：**重組蛋白質**\n  - 子項目\n* 星號條列\n\n1. 第一\n2. 第二");
    expect(html).toContain("<h3");
    expect(html).toContain("一、核心精神");
    expect(html).toContain("<strong");
    expect(html).toContain("重組蛋白質");
    expect((html.match(/<ul/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(html).toContain("<ol");
    expect(html).not.toContain("## ");
    expect(html).not.toContain("**");
  });

  it("連結可點、另開分頁；跳脫字元（\\&）還原", () => {
    const html = render("[食藥署公告](https://www.fda.gov.tw/TC/newsContent.aspx?cid=5072\\&id=31740)");
    expect(html).toContain('href="https://www.fda.gov.tw/TC/newsContent.aspx?cid=5072&amp;id=31740"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("食藥署公告");
  });

  it("表格轉成 table，外層可橫向捲動", () => {
    const html = render("| 項目 | 費用 |\n|---|---|\n| 授權申請 | 4,000 元 |");
    expect(html).toContain("overflow-x-auto");
    expect(html).toContain("<th");
    expect(html).toContain("4,000 元");
  });

  it("不轉譯原始 HTML，也不讓 javascript: 連結可點", () => {
    const html = render('<script>alert(1)</script><img src=x onerror="alert(1)">\n\n[點我](javascript:alert(1))\n\n![圖](https://evil.test/x.png)');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<img");
    expect(html).toContain("點我");
  });
});
