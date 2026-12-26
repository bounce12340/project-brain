import { describe, expect, it } from "vitest";
import { BRIEF_TEXT, fill } from "../src/brief-i18n";
import { briefReady, buildBriefBoard, canPrepareBrief, childHeadline, decisionStale, headlineOutdated, isLate, missingHeadlines, nextKeyDate, readDashboardView, shortDate, type BriefProject } from "../src/project-brief";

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
    expect(nextKeyDate(sections.ongoing[0].project)).toMatchObject({ date: "2027-01-15", title: "送件" });
  });

  it("關鍵日期已過的移到需要注意，就算很久沒更新；暫停的除外；目標日比里程碑早時看目標日", () => {
    const late = { next_milestone: { title: "送件", due_date: "2026-12-01" } };
    const { sections } = buildBriefBoard([project("逾期", { ...late, last_activity_at: "2026-10-01 00:00:00" }), project("停", { ...late, status: "paused" }), project("今天", { target_date: "2026-12-26" })], NOW);
    expect([ids(sections.attention), ids(sections.paused), ids(sections.ongoing)]).toEqual([["逾期"], ["停"], ["今天"]]);
    expect(nextKeyDate(project("a", { target_date: "2026-12-16", next_milestone: { title: "收尾", due_date: "2027-02-01" } }))).toMatchObject({ date: "2026-12-16", title: null });
    // 子專案逾期時母專案一起移過去，日期標出是哪個子專案；做完的子專案不算
    const parent = buildBriefBoard([project("母"), project("子", { parent_id: "母", ...late }), project("完", { parent_id: "母", progress: 100, target_date: "2026-01-01" })], NOW).sections.attention[0];
    expect(parent.keyDate).toMatchObject({ date: "2026-12-01", project: { id: "子" } });
    // 暫停的子專案日期過了不算逾期，也不蓋掉母專案自己的日期
    const running = buildBriefBoard([project("母", { target_date: "2027-01-15" }), project("停子", { parent_id: "母", status: "paused", target_date: "2026-11-16" })], NOW).sections.ongoing[0];
    expect([running.keyDate?.date, isLate(project("停", { status: "paused", target_date: "2026-11-16" }), "2026-12-26")]).toEqual(["2027-01-15", false]);
    // 用台北日期判斷：UTC 還是 25 日、台北已經 26 日時，25 日到期就是逾期
    expect(ids(buildBriefBoard([project("昨天", { target_date: "2026-12-25" })], Date.parse("2026-12-25T17:00:00Z")).sections.attention)).toEqual(["昨天"]);
  });

  it("做完的子專案留著的舊燈號不會讓母專案一直在需要注意", () => {
    const { sections } = buildBriefBoard([project("母", { health: "on_track", health_at: "2026-12-20 00:00:00" }), project("子", { parent_id: "母", progress: 100, health: "at_risk", health_at: "2026-12-20 00:00:00" })], NOW);
    expect(ids(sections.ongoing)).toEqual(["母"]);
    expect(sections.ongoing[0].lit?.id).toBe("母");
  });

  it("母專案暫停、子專案還在做時不收進暫停", () => {
    const { sections } = buildBriefBoard([project("母", { status: "paused" }), project("子", { parent_id: "母" }), project("都停", { status: "paused" }), project("子停", { parent_id: "都停", status: "paused" })], NOW);
    expect([ids(sections.ongoing), ids(sections.paused)]).toEqual([["母"], ["都停"]]);
  });

  it("燈號來自子專案時一併帶出那個子專案的結論；母專案沒寫時拿子專案的補上", () => {
    const red = { parent_id: "母", health: "off_track", health_at: "2026-12-20 00:00:00" } as const;
    const item = buildBriefBoard([project("母", { headline: "一切順利", health: "on_track", health_at: "2026-12-20 00:00:00" }), project("子", { ...red, headline: "卡在補件" })], NOW).sections.attention[0];
    expect([item.lit?.id, childHeadline(item)?.id]).toEqual(["子", "子"]);
    const [filled] = buildBriefBoard([project("母"), project("甲", { parent_id: "母" }), project("乙", { parent_id: "母", headline: "x" })], NOW).sections.ongoing;
    expect(childHeadline(filled)?.id).toBe("乙");
    // 亮燈的子專案沒寫結論時，仍然帶出其他子專案的，和「已填寫」的計算一致；優先用還沒做完的
    const [mixed] = buildBriefBoard([project("母"), project("完", { parent_id: "母", progress: 100, headline: "做完了" }), project("甲", { ...red }), project("乙", { parent_id: "母", headline: "x" })], NOW).sections.attention;
    expect([mixed.lit?.id, childHeadline(mixed)?.id]).toEqual(["甲", "乙"]);
    expect(missingHeadlines(buildBriefBoard([project("母"), project("乙", { parent_id: "母", headline: "x" }), project("丙")], NOW))).toBe(1);
  });
});

describe("主管摘要的小工具", () => {
  it("日期只寫月日，離太遠或過去太久才加年份", () => {
    expect(shortDate("2027-01-15", "2026-12-26")).toBe("1/15");
    expect(shortDate("2027-12-31", "2026-12-26")).toBe("2027/12/31");
    expect(shortDate("2026-03-31", "2026-12-26")).toBe("2026/3/31");
  });

  it("結論之後又有人寫進度才算過期；同時寫入的、改名之類的小更新不算", () => {
    const at = { headline: "x", headline_at: "2026-12-20 00:00:00" };
    expect(headlineOutdated(project("a", { ...at, last_note_at: "2026-12-20 00:00:01" }))).toBe(false);
    expect(headlineOutdated(project("a", { ...at, last_note_at: "2026-12-21 00:00:00" }))).toBe(true);
    expect(headlineOutdated(project("a", { ...at, last_note_at: null, last_activity_at: "2026-12-25 00:00:00" }))).toBe(false);
    expect(headlineOutdated(project("a"))).toBe(false);
  });

  it("待決定的事超過 14 天沒再確認就提醒", () => {
    expect(decisionStale(project("a", { decision_needed: "x", decision_at: "2026-12-01 00:00:00" }), NOW)).toBe(true);
    expect(decisionStale(project("a", { decision_needed: "x", decision_at: "2026-12-20 00:00:00" }), NOW)).toBe(false);
    expect(decisionStale(project("a", { decision_at: "2026-12-01 00:00:00" }), NOW)).toBe(false);
  });

  it("可以填摘要的人與後端的編輯權一致：沒有自己專案的管理員可以，同組實習生不行", () => {
    const target = { owner_id: "o", group_id: "g", member_ids: ["m"] };
    const can = (id: string, role: string, group_id = "x") => canPrepareBrief(target, { id, role, group_id });
    expect([can("a", "admin"), can("o", "member"), can("m", "intern"), can("z", "member", "g")]).toEqual([true, true, true, true]);
    expect([can("z", "intern", "g"), can("z", "member"), canPrepareBrief(target, null)]).toEqual([false, false, false]);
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
