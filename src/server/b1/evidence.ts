/** 单店经营事实及其明细。诊断和看板共用同一分组、时间窗与首次答案口径。 */
import "server-only";
import { feedbackKind } from "@/domain/a1/feedback-kind";
import { trafficEvidence } from "./traffic";
import { shopDataRoot, withShopDb } from "@/server/shops/store";
import { createHash } from "node:crypto";
import { diagnosisWindows, type B1Evidence, type B1Fact, type B1Period, type B1Window } from "@/domain/b1/evidence";
import type { ShopConfig } from "@/domain/shops";
import { IDLE_MINUTES, readA1FunnelRows } from "@/server/shops/a1-funnel";
import { readPeriodActivity } from "@/server/shops/activity";
import { readMemberRecords, type MemberRecord } from "@/server/a3/members";

type Activity = ReturnType<typeof readPeriodActivity>;
type EvidenceRow =
  | { source: "visits"; record: Activity["visits"][number] }
  | { source: "feedback"; record: Activity["feedbacks"][number] }
  | { source: "members"; record: MemberRecord };

interface Group {
  kind: B1Fact["kind"];
  label: string;
  records: EvidenceRow[];
  value: number;
  unit: string;
  actionLabel: string;
  /** 分母必须来自同一次查询、同一门店、同一时间窗。 */
  base?: string;
}

/** 店铺可更改选项文案。同一标识在两种历史语义下分别计数。 */
function snapshotKey(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function collect(shop: ShopConfig, window: B1Window): Map<string, Group> {
  const { visits, feedbacks } = readPeriodActivity(shop, window);
  const members = readMemberRecords([shop], window);
  const groups = new Map<string, Group>();
  const points = new Map(shop.cards.map(card => [card.cardId, card.pointLabel]));

  function group(id: string, kind: Group["kind"], label: string, unit: string, actionLabel: string, base?: string) {
    let found = groups.get(id);
    if (!found) {
      found = { kind, label, unit, actionLabel, base, value: 0, records: [] };
      groups.set(id, found);
    }
    return found;
  }
  function contribute(target: Group, row: EvidenceRow, count = 1) {
    target.records.push(row);
    target.value += count;
  }

  const visitsTotal = group("visits", "visits", "点位访问次数", "次", "查看点位访问");
  for (const visit of visits) {
    const row: EvidenceRow = { source: "visits", record: visit };
    const label = points.get(visit.cardId) ?? visit.pointLabel;
    contribute(visitsTotal, row, visit.count);
    contribute(group("visit-point." + visit.cardId, "visits", label + "访问次数", "次", "核对点位访问", "visits"), row, visit.count);
    const hour = String(visit.hour).padStart(2, "0");
    contribute(group("visit-hour." + hour, "time", hour + " 时至 " + hour + " 时 59 分的点位访问次数", "次", "查看时段分布", "visits"), row, visit.count);
  }

  const original = group("internal", "feedback", "顾客原文", "条", "查看内部反馈");
  const assisted = group("confirmed", "feedback", "顾客已确认的评价草稿", "条", "查看已确认草稿");
  const submitted = group("submitted", "feedback", "发送给商家的反馈", "条", "查看全部反馈");
  for (const feedback of feedbacks) {
    const row: EvidenceRow = { source: "feedback", record: feedback };
    contribute(submitted, row);
    if (feedbackKind(feedback) === "original") {
      contribute(original, row);
      const label = points.get(feedback.cardId) ?? feedback.pointLabel;
      contribute(group("internal-point." + feedback.cardId, "feedback", "从" + label + "提交的顾客原文", "条", "查看该点位的内部反馈", "internal"), row);
    } else {
      contribute(assisted, row);
    }
    const seen = new Set<string>();
    for (const fact of feedback.facts) {
      const id = "tag." + snapshotKey(fact.id, fact.dimension, fact.label);
      if (seen.has(id)) continue;
      seen.add(id);
      contribute(group(id, "tag", "反馈中勾选「" + fact.label + "」的记录", "条", "查看所选事实", "submitted"), row);
    }
  }

  const joined = group("joined", "members", "新增匿名会员卡", "张", "查看首次入会记录");
  const weekly = group("weekly", "members", "入会时自报平均每周至少来一次的新增会员卡", "张", "查看首次频次选择", "joined");
  for (const member of members) {
    const row: EvidenceRow = { source: "members", record: member };
    contribute(joined, row);
    const point = points.get(member.cardId) ?? member.pointLabel;
    contribute(group("member-point." + member.cardId, "members", "首次从" + point + "入会的新增会员卡", "张", "查看首次点位", "joined"), row);
    if (member.first.frequency.id !== "weekly") continue;
    contribute(weekly, row);
    const preference = member.first.preference;
    contribute(group("weekly-pref." + snapshotKey(preference.id, preference.label), "members",
      "入会自报每周到店并首选「" + preference.label + "」的会员卡", "张", "核对入会时的选择", "weekly"), row);
  }
  return groups;
}

export function b1EvidenceView(kind: B1Fact["kind"]) {
  if (kind === "members") return "overview";
  return kind === "visits" || kind === "time" ? "touchpoints" : "reviews";
}

const paths = { overview: "/merchant", reviews: "/merchant/reviews", touchpoints: "/merchant/touchpoints" };

function makeSnapshot(shop: ShopConfig, period: B1Period, asOf: Date) {
  const { current, previous } = diagnosisWindows(period, asOf);
  const now = collect(shop, current);
  const before = collect(shop, previous);
  const keys = new Set([...now.keys(), ...before.keys()]);
  const facts: B1Fact[] = [];
  for (const id of keys) {
    const group = (now.get(id) ?? before.get(id))!;
    const value = now.get(id)?.value ?? 0;
    const previousValue = before.get(id)?.value ?? 0;
    const denominator = group.base ? (now.get(group.base)?.value ?? 0) : undefined;
    const params = new URLSearchParams({ shop: shop.merchant.id, b1Fact: id, period, asOf: asOf.toISOString() });
    const href = paths[b1EvidenceView(group.kind)] + "?" + params.toString();
    const baseLabel = group.base ? now.get(group.base)?.label : undefined;
    const context = baseLabel ? "；本期全部" + baseLabel + "共 " + denominator + " " + group.unit : "";
    facts.push({ id, kind: group.kind, label: group.label, value, previous: previousValue, unit: group.unit,
      description: group.label + "，" + current.label + " " + value + " " + group.unit + "，" + previous.label + " " + previousValue + " " + group.unit + context + "。",
      denominator, href, actionLabel: group.actionLabel });
  }
  const funnelNow = readA1FunnelRows(shop.merchant.id, current);
  const funnelBefore = readA1FunnelRows(shop.merchant.id, previous);
  const params = new URLSearchParams({ shop: shop.merchant.id, period, asOf: asOf.toISOString(), funnel: "a1" });
  const evidence: B1Evidence = { shopId: shop.merchant.id, period, asOf: asOf.toISOString(), current, previous, facts,
    funnel: { since: funnelNow.since, idleMinutes: IDLE_MINUTES, current: funnelNow.summary, previous: funnelBefore.summary,
      href: "/merchant/touchpoints?" + params.toString() },
    coverage: [] };
  return { evidence, now, before };
}

/** 调用方先验证经营者归属。对外只返回聚合事实，原文与会员答案不会传入模型。 */
export function readB1Evidence(shop: ShopConfig, period: B1Period = "week", asOf = new Date()): B1Evidence {
  const {evidence} = makeSnapshot(shop, period, asOf);
  const traffic = withShopDb(db => trafficEvidence(db,shopDataRoot(),shop.merchant.id,evidence.current,evidence.previous));
  if (traffic) {
    evidence.traffic = traffic;
    evidence.coverage.push(traffic.status === "ready"
      ? "监控只统计当前标定，按已结束的五分钟区间汇总，缺测不算空场。门线人次与扫码或碰卡访问分开。"
      : "监控汇总暂不可用，实际客流及区域占用未知。");
  }
  return evidence;
}

/** 与诊断完全相同的分组决定明细；记录种类对应现有经营看板。 */
export function readB1Detail(shop: ShopConfig, period: B1Period, asOf: Date, id: string, prior: boolean) {
  const { evidence, now, before } = makeSnapshot(shop, period, asOf);
  const fact = evidence.facts.find(item => item.id === id);
  if (!fact) return null;
  return { fact, window: prior ? evidence.previous : evidence.current, records: (prior ? before : now).get(id)?.records ?? [] };
}
