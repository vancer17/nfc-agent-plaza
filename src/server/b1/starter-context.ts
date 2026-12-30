/** B1 新会话推荐。只提供范围、周期和可查的资料类别，不向文案模型传递经营内容。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import type { B1Period } from "@/domain/b1/diagnosis";
import { beijingOffsetMs, diagnosisWindows } from "@/domain/b1/evidence";
import { isGroupScope } from "./group-scope";
import { completeBounds } from "./store-records";

/** 在已复核归属的事务内探测可用来源，给模型和首屏备用问题提供一致的选题依据。 */
export function starterContext(
  db: DatabaseSync, owner: string, scope: string, period: B1Period, now: Date,
): { input: string; questions: string[] } {
  const group = isGroupScope(scope);
  const { current } = diagnosisWindows(period, now);
  const hourly = completeBounds(current, 1), daily = completeBounds(current, 24);
  const day = new Date(now.getTime() + beijingOffsetMs).getUTCDay();
  const phase = day === 0 || day === 6 ? "周末" : day <= 2 ? "周初" : "周中";
  const week = period === "week" ? "本周" : "上周";
  const topics: string[] = [], questions: string[] = [];
  const schema = new Set<string>();
  for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','index')").iterate()) {
    schema.add(String(row.name));
  }

  /** 各来源只查一条是否命中。旧库缺少联合索引时跳过，表名和表达式只取自下方固定查询。 */
  function hasRecords(
    index: string, table: string, shopKey: string, time: string, bounds: ReturnType<typeof completeBounds>,
  ): boolean {
    if (!bounds || !schema.has(index)) return false;
    const shops = group ? "s.owner=?" : "s.owner=? AND s.id=?";
    const ids = group ? [owner] : [owner, scope];
    return Boolean(db.prepare(`SELECT 1 FROM shops s WHERE ${shops} AND EXISTS (
      SELECT 1 FROM ${table} INDEXED BY ${index}
      WHERE ${shopKey}=s.id AND ${time}>=? AND ${time}<?) LIMIT 1`).get(...ids, bounds.start, bounds.end));
  }

  if (hasRecords("visits_shop_opened_iso", "store_visits", "shop", "strftime('%Y-%m-%dT%H:%M:%fZ',opened)", hourly)) {
    topics.push("点位页面访问次数");
    questions.push(group ? week + "各店点位访问量如何？" : week + "哪些点位访问最多？");
  }
  if (hasRecords("a3_members_shop_joined", "a3_members", "shop_id", "joined_at", daily)) {
    topics.push("新会员卡数量");
    questions.push(group ? week + "各店新办了几张会员卡？" : week + "新会员卡来自哪些点位？");
  }
  // 反馈和评价任务的统计都依赖原访问，任务提交还依赖反馈表。
  if (schema.has("store_visits") && schema.has("store_feedback")) {
    if (hasRecords("feedback_shop_submitted", "store_feedback", "shop", "json_extract(payload,'$.submitted')", daily)) {
      topics.push("顾客反馈提交次数");
      questions.push(week + (group ? "各店" : "") + "收到了几条顾客反馈？");
    }
    if (hasRecords("a1_task_shop_start", "a1_task_starts", "shop", "started", daily)) {
      topics.push("评价任务开始和提交数量");
      questions.push(week + (group ? "各店" : "") + "的评价任务有多少已提交？");
    }
  }

  const review = week + (group ? "各店" : "店里") + "哪些指标值得先看？";
  if (group) {
    questions.push(review, "规模不同的门店怎么比较？", "各店还缺哪些经营数据？",
      phase === "周末" ? "周末各店怎么安排人手？" : "怎么选门店试做新活动？",
      "各店的促销效果怎么衡量？", "怎么判断哪些做法值得推广？");
  } else {
    questions.push(review, "账单怎么整理才方便对比？", "怎样让新顾客愿意再来？",
      phase === "周末" ? "周末怎么安排高峰期人手？" : "怎么找出店里最忙的时段？",
      "想算客单价要提供哪些数？", "怎么判断促销有没有用？");
  }
  const direction = group ? "只问跨店比较或如何在各店试点，不涉及账单、附件、图片、地图或报告。" : "围绕本店的客源、活动、回头客或经营安排，账单可作为一项可选方向。";
  const input = JSON.stringify({
    范围: group ? "所有门店" : "单店", 周期: current.label, 当前时段: phase, 期间有记录的类别: topics,
    可提问方向: direction + (topics.length ? "优先根据有记录的类别提出一到三个查数问题。" : "只问具体做法、活动策划或分析准备，不问查数或现状。"),
  });
  return { input, questions: questions.slice(0, 6) };
}
