import { describe, expect, it } from "vitest";
import { BRIEF_TEXT, fill } from "../src/brief-i18n";
import { briefReady, buildBriefBoard, headlineOutdated, nextKeyDate, readDashboardView, shortDate, type BriefProject } from "../src/project-brief";

const NOW = Date.parse("2026-12-26T04:00:00Z");
const project = (id: string, extra: Partial<BriefProject> = {}): BriefProject => ({ id, name: id, status: "active", progress: 40, health: null, health_at: null, headline: null, headline_at: null, decision_needed: null, next_milestone: null, target_date: null, parent_id: null, last_activity_at: "2026-12-20 00:00:00", ...extra });
const ids = (items: Array<{ project: BriefProject }>) => items.map((item) => item.project.id);

describe("儀表板主管版面的分區", () => {
  it("有風險的排在需要注意（落後在前），完成、暫停、太久沒更新的各自收起", () => {
    const { sections } = buildBriefBoard([
      project("進行"), project("風險", { health: "at_risk", health_at: "2026-12-20 00:00:00" }), project("落後", { health: "off_track", health_at: "2026-12-20 00:00:00" }),
      project("完成", { progress: 100 }), project("暫停", { status: "paused" }), project("停滯", { last_activity_at: "2026-11-01 00:00:00" }),
    ], NOW);
    expect(ids(sections.attention)).toEqual(["落後", "風險"]);
    expect(ids(sections.ongoing)).toEqual(["進行"]);
    expect([ids(sections.done), ids(sections.paused), ids(sections.quiet)]).toEqual([["完成"], ["暫停"], ["停滯"]]);
  });

  it("有風險的專案就算暫停或很久沒更新也不會被收起來", () => {
    const { sections } = buildBriefBoard([project("a", { health: "at_risk", health_at: "2026-10-30 00:00:00", last_activity_at: "2026-10-30 00:00:00", status: "paused" })], NOW);
    expect(ids(sections.attention)).toEqual(["a"]);
  });

  it("子專案收在母專案底下；子專案亮黃燈時母專案跟著移到需要注意；母專案看不到時子專案自己列出", () => {
    const parent = project("預算管理");
    const child = project("財務", { parent_id: "預算管理", health: "at_risk", health_at: "2026-12-20 00:00:00" });
    const { sections } = buildBriefBoard([parent, child], NOW);
    expect(ids(sections.attention)).toEqual(["預算管理"]);
    expect(sections.attention[0].children.map((item) => item.id)).toEqual(["財務"]);
    expect(ids(buildBriefBoard([child], NOW).sections.attention)).toEqual(["財務"]);
  });

  it("母專案 100% 但子專案還沒完成時不算完成", () => {
    const { sections } = buildBriefBoard([project("母", { progress: 100 }), project("子", { parent_id: "母" })], NOW);
    expect(ids(sections.done)).toEqual([]);
    expect(ids(sections.ongoing)).toEqual(["母"]);
  });

  it("需要主管決定的事不分區塊都列出來，包含子專案", () => {
    const board = buildBriefBoard([project("母"), project("子", { parent_id: "母", decision_needed: "是否加購" }), project("停", { status: "paused", decision_needed: "是否續辦" })], NOW);
    expect(board.decisions.map((item) => item.id)).toEqual(["子", "停"]);
  });

  it("同一區依下一個關鍵日期排序；沒有里程碑時用目標日", () => {
    const { sections } = buildBriefBoard([project("晚", { target_date: "2027-05-01" }), project("沒日期"), project("早", { next_milestone: { title: "送件", due_date: "2027-01-15" }, target_date: "2027-12-31" })], NOW);
    expect(ids(sections.ongoing)).toEqual(["早", "晚", "沒日期"]);
    expect(nextKeyDate(sections.ongoing[0].project)).toEqual({ date: "2027-01-15", title: "送件" });
  });
});

describe("主管摘要的小工具", () => {
  it("日期只寫月日，離太遠或過去太久才加年份", () => {
    expect(shortDate("2027-01-15", "2026-12-26")).toBe("1/15");
    expect(shortDate("2027-12-31", "2026-12-26")).toBe("2027/12/31");
    expect(shortDate("2026-03-31", "2026-12-26")).toBe("2026/3/31");
  });

  it("結論之後又有新進度才算過期；同時寫入的不算", () => {
    expect(headlineOutdated(project("a", { headline: "x", headline_at: "2026-12-20 00:00:00", last_activity_at: "2026-12-20 00:00:01" }))).toBe(false);
    expect(headlineOutdated(project("a", { headline: "x", headline_at: "2026-12-20 00:00:00", last_activity_at: "2026-12-21 00:00:00" }))).toBe(true);
    expect(headlineOutdated(project("a"))).toBe(false);
  });

  it("自己選過的顯示方式優先；沒選過或讀不到時交給 briefReady 決定", () => {
    expect(readDashboardView({ getItem: () => "full" })).toBe("full");
    expect(readDashboardView({ getItem: () => null })).toBeNull();
    expect(readDashboardView({ getItem: () => { throw new Error("blocked"); } })).toBeNull();
  });

  it("攤開顯示的專案有一半以上寫了結論才預設切到主管摘要，收起來的不算", () => {
    expect(briefReady([], NOW)).toBe(false);
    expect(briefReady([project("a"), project("b")], NOW)).toBe(false);
    expect(briefReady([project("a", { headline: "x" }), project("b"), project("c")], NOW)).toBe(false);
    expect(briefReady([project("a", { headline: "x" }), project("b"), project("完成", { progress: 100 }), project("停", { status: "paused" })], NOW)).toBe(true);
  });

  it("中英文的欄位一致，代入的變數也一致", () => {
    expect(Object.keys(BRIEF_TEXT.en).sort()).toEqual(Object.keys(BRIEF_TEXT.zh).sort());
    const vars = (value: unknown) => typeof value === "string" ? [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort() : [];
    for (const key of Object.keys(BRIEF_TEXT.zh) as Array<keyof typeof BRIEF_TEXT.zh>) expect(vars(BRIEF_TEXT.en[key]), key).toEqual(vars(BRIEF_TEXT.zh[key]));
    expect(fill("{done}/{total}", { done: 1, total: 3 })).toBe("1/3");
  });
});
