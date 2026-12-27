/** 北京时间周边界、首次答题来源和当前偏好在回访修改后保持各自口径。 */
import { describe, expect, it } from "vitest";
import type { MemberRecord } from "@/server/a3/members";
import type { ShopConfig } from "@/domain/shops";
import { memberDetails, memberMetrics, memberUrl, weekStartInShanghai } from "./member-metrics";
import { pointActivity } from "./point-activity";

const source = { shopId: "shop-1", cardId: "ABC123", pointLabel: "一楼桌台" };
const store: ShopConfig = {
  merchant: { id: source.shopId, name: "测试门店", category: "restaurant", categoryLabel: "餐饮",
    address: "", description: "", businessHours: "", reviewTargets: [] },
  status: "active", enabledApps: ["a3"], a2SamplePack: null, version: 1, items: [], cards: [], facts: [], photos: [],
};
const choice = (id: string, label: string) => ({ id, label, tag: label });
function card(id: string, joinedAt: string, preference = "菜品口味"): MemberRecord {
  const first = { frequency: choice("weekly", "平均每周至少一次"), preference: choice("taste", preference), ruleVersion: "test-v1" };
  return {
    ...source, id, joinedAt, updatedAt: joinedAt, first,
    current: { ...first, preference: choice("speed", "出餐速度") },
  };
}

describe("匿名会员经营统计", () => {
  it("上海周一零时即进入新周，纳入边界并排除上一周和未来", () => {
    const now = new Date("2026-12-06T16:00:05.000Z");
    expect(new Date(weekStartInShanghai(now)).toISOString()).toBe("2026-12-06T16:00:00.000Z");
    const metrics = memberMetrics([
      card("old", "2026-12-06T15:59:59.999Z"),
      card("current", "2026-12-06T16:00:00.000Z"),
      card("future", "2026-12-06T16:00:06.000Z"),
    ], now);
    expect(metrics.joined.map(record => record.id)).toEqual(["current"]);
  });

  it("回访修改后入会时高频分组及偏好明细稳定，当前分布读取最近确认选择", () => {
    const now = new Date("2026-12-08T08:00:00.000Z");
    const record = card("one", "2026-12-07T00:00:00.000Z");
    record.current = { ...record.current, frequency: choice("monthly", "每月会来") };
    const metrics = memberMetrics([record], now);
    expect(metrics.weeklyPreferences).toEqual([["菜品口味", 1]]);
    expect(metrics.currentPreferences).toEqual([["出餐速度", 1]]);
    expect(memberDetails(metrics, { memberScope: "weeklyPreference", preference: "菜品口味" })?.records).toEqual([record]);
    expect(memberDetails(metrics, { memberScope: "current", preference: "菜品口味" })?.records).toEqual([]);
    expect(memberDetails(metrics, { memberScope: "current", preference: "出餐速度" })?.records).toEqual([record]);
    expect(memberDetails(metrics, { memberScope: "point", point: "OTHER" })?.records).toEqual([]);
    expect(memberUrl("s1", { memberScope: "point", point: "ABC123" })).toBe("/merchant?shop=s1&memberScope=point&point=ABC123#member-records");
  });

  it("旧桌台沿用通用点位类型，点位名与累计数仍按卡号归属", /** 旧数据无需迁移。 */ () => {
    const shop: ShopConfig = { ...store, cards: [{ merchantId: source.shopId, pointId: "table", cardId: source.cardId,
      pointType: "table", pointLabel: source.pointLabel }] };
    expect(pointActivity([shop], [{ ...source, count: 3 }], [source])).toMatchObject([
      { id: source.cardId, type: "具体区域", label: source.pointLabel, count: 3, members: 1, removed: false },
    ]);
  });

  it("移除的点位仅有开卡记录时也能追溯，访问数与开卡数分别累计", /** 删除点位不影响历史统计。 */ () => {
    const visits = [{ ...source, cardId: "QWERTY", pointLabel: "前台", count: 3 }];
    const rows = pointActivity([store], visits, [source, source]);
    expect(rows).toMatchObject([
      { id: "QWERTY", label: "前台", count: 3, members: 0, removed: true },
      { id: "ABC123", label: "一楼桌台", count: 0, members: 2, removed: true },
    ]);
  });
});
