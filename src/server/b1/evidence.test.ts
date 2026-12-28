/** 保证诊断所用数字与点开的反馈、入会明细同口径，包含旧访问和上海周界。 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { businessTimestamp, businessWindow, diagnosisWindows, formatDiagnosisWindow } from "@/domain/b1/evidence";
import { memberRules } from "@/domain/a3/member";
import { memberAtPoint } from "@/server/a3/members";
import { createShop, saveShop, withShopDb } from "@/server/shops/store";
import { recordVisit } from "@/server/shops/activity";
import { readB1Detail, readB1Evidence } from "./evidence";
import { reviewReady } from "../../../test/fixtures/review";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "b1-evidence-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const anchor = new Date("2026-12-08T04:00:00.000Z");
const start = "2026-12-06T16:00:00.000Z";

it("工具参考区间使用北京时间，跨周零点与尚未结束的当天仍对应原始查询时刻",
  /** 原始端点供快照查询，投影端点可直接用于精确复查，带偏移量的时刻不会重复加八小时。 */
  (): void => {
    const asOf = new Date("2026-12-28T12:09:46.123Z");
    const { current } = diagnosisWindows("week", asOf);
    const range = businessWindow(current);
    expect(range).toEqual({ 开始: "2026-12-28T00:00:00.000+08:00", 结束: "2026-12-28T20:09:46.123+08:00" });
    expect(current).toMatchObject({ start: "2026-12-27T16:00:00.000Z", end: asOf.toISOString() });
    expect(Date.parse(range.开始)).toBe(Date.parse(current.start));
    expect(Date.parse(range.结束)).toBe(asOf.getTime());
    expect(businessTimestamp(range.结束)).toBe(range.结束);
    expect(formatDiagnosisWindow({ start: range.开始, end: range.结束 }))
      .toBe("2026/12/28 00:00:00 起，至 2026/12/28 20:09:46.123 之前");
  },
);

it("上海周一开始，进行中的本周与前周同星期同时刻比较，上周只与整周比较", () => {
  expect(diagnosisWindows("week", anchor)).toMatchObject({
    current: { start, end: anchor.toISOString() },
    previous: { start: "2026-11-29T16:00:00.000Z", end: "2026-12-01T04:00:00.000Z" },
  });
  expect(diagnosisWindows("lastWeek", anchor)).toMatchObject({
    current: { start: "2026-11-29T16:00:00.000Z", end: start },
    previous: { start: "2026-11-22T16:00:00.000Z", end: "2026-11-29T16:00:00.000Z" },
  });
});

it("经营者和分析模型看到的北京时间正确区分完整日、截止前时刻及零长度",()=>{
  const full=diagnosisWindows("lastWeek",anchor);
  expect(formatDiagnosisWindow(full.current)).toBe("2026年11月30日至2026年12月6日（含首尾两天）");
  expect(formatDiagnosisWindow(full.previous)).toBe("2026年11月23日至2026年11月29日（含首尾两天）");
  expect(formatDiagnosisWindow({start,end:"2026-12-07T16:00:00.000Z"})).toBe("2026年12月7日（全天）");
  const midday=diagnosisWindows("week",new Date("2026-12-08T04:08:02.123Z"));
  expect(formatDiagnosisWindow(midday.current)).toBe("2026/12/07 00:00:00 起，至 2026/12/08 12:08:02.123 之前");
  expect(formatDiagnosisWindow(diagnosisWindows("week",new Date(start)).current)).toBe("空区间（2026/12/07 00:00:00，尚未累计）");
});

it("按反馈提交时间而非开卡时间取数，排除其他门店和截止时刻；明细、文本和数字均可核实", () => {
  function shop(name: string) {
    const saved = createShop(name, { name, category: "restaurant" });
    return saveShop(name, saved.merchant.id, reviewReady({ ...saved, status: "active", enabledApps: ["a1", "a3"] }));
  }
  const own = shop("甲餐厅"), other = shop("乙餐厅");
  function feedback(card: string, opened: string, submitted: string, text: string) {
    const id = randomUUID();
    recordVisit(card, id, { score: 2, text, itemId: null, tagIds: [] });
    withShopDb(db => {
      db.prepare("UPDATE store_visits SET opened=? WHERE id=?").run(opened, id);
      db.prepare("UPDATE store_feedback SET payload=json_set(payload,'$.submitted',?) WHERE visit=?").run(submitted, id);
    });
  }
  const code = own.cards[0].cardId;
  feedback(code, "2026-12-06 16:00:00", "2026-12-07T08:49:23.111Z", "当前入店反馈");
  feedback(code, "2026-12-06 15:59:59", "2026-12-06T16:00:01.000Z", "上周进店本周确认");
  feedback(code, "2026-12-01T01:10:00.000Z", "2026-12-01T01:10:03.111Z", "对照期反馈");
  feedback(code, anchor.toISOString(), anchor.toISOString(), "截止时刻排除");
  feedback(other.cards[0].cardId, start, start, "其他店的反馈");
  const evidence = readB1Evidence(own, "week", anchor);
  expect(evidence.facts.find(f => f.id === "visits")).toMatchObject({ value: 1, previous: 1 });
  const point = evidence.facts.find(f => f.id === "internal-point." + code)!;
  expect(point).toMatchObject({ value: 2, previous: 1, denominator: 2 });
  expect(point.href).toContain("/merchant/reviews?");
  expect(new URL(point.href, "https://example.test").searchParams.get("asOf")).toBe(anchor.toISOString());
  expect(evidence.facts.find(f => f.id === "visit-hour.00")?.value).toBe(1);
  const current = readB1Detail(own, "week", anchor, point.id, false)!.records;
  expect(current.map(row => row.source === "feedback" && row.record.text)).toEqual(["当前入店反馈", "上周进店本周确认"]);
  expect(readB1Detail(own, "week", anchor, point.id, true)?.records).toHaveLength(1);
  expect(JSON.stringify(evidence)).not.toContain("当前入店反馈");
});

it("会员入会诊断按首次答案和首次点位归因，修改当前偏好不会改写历史", () => {
  const draft = createShop("owner", { name: "午间门店", category: "restaurant" });
  const shop = saveShop("owner", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a3"] });
  const card = shop.cards[0].cardId;
  const url = "https://example.test/api/a3/cards/" + card;
  const cookie = memberAtPoint(card, new Request(url)).cookie!.split(";")[0];
  const request = () => new Request(url, { headers: { cookie } });
  const answers = { ruleVersion: memberRules().version, frequencyId: "weekly", preferenceId: "quality" };
  const first = memberAtPoint(card, request(), { kind: "join", answers }).body.member!;
  memberAtPoint(card, request(), { kind: "edit", revision: first.revision, answers: { ...answers, preferenceId: "value" } });
  withShopDb(db => db.prepare("UPDATE a3_members SET joined_at=? WHERE id=?").run(start, first.id));
  const facts = readB1Evidence(shop, "week", anchor).facts;
  expect(facts.find(f => f.id === "weekly")).toMatchObject({ value: 1 });
  const preferred = facts.find(f => f.id.startsWith("weekly-pref."))!;
  expect(preferred.label).toContain("品质");
  expect(preferred.label).not.toContain("价格");
  expect(preferred).toMatchObject({ value: 1, denominator: 1 });
  expect(readB1Detail(shop, "week", anchor, preferred.id, false)?.records.length).toBe(1);
});
