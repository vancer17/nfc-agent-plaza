/** 匿名会员卡统计。周一北京时间零时划分统计周，新增指标始终使用开卡答案。 */
import type { MemberRecord } from "@/server/a3/members";

export interface MemberQuery {
  memberScope?: string;
  preference?: string;
  point?: string;
  memberPage?: string;
}

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 将本地周一零点还原为 UTC 时间戳，避免测试机或服务进程时区影响边界。 */
export function weekStartInShanghai(now: Date): number {
  const local = new Date(now.getTime() + CHINA_OFFSET_MS);
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysSinceMonday) - CHINA_OFFSET_MS;
}

/** 按保存的选项原文计数，可跨业态查看含义相同的答案。 */
function preferenceCounts(records: MemberRecord[], answers: "first" | "current") {
  const counts = new Map<string, number>();
  for (const record of records) {
    const label = record[answers].preference.label;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([left, a], [right, b]) => b - a || left.localeCompare(right, "zh-CN"));
}

/** 页面上的统计与下钻共用同一批门店记录、时间边界及频次规则。 */
export function memberMetrics(records: MemberRecord[], now: Date) {
  const start = weekStartInShanghai(now);
  const end = now.getTime();
  const joined = records.filter(record => {
    const time = Date.parse(record.joinedAt);
    return time >= start && time <= end;
  });
  const weekly = joined.filter(record => record.first.frequency.id === "weekly");
  return {
    records, joined, weekly, start,
    weeklyPreferences: preferenceCounts(weekly, "first"),
    currentPreferences: preferenceCounts(records, "current"),
  };
}

export function memberDetails(metrics: ReturnType<typeof memberMetrics>, query: MemberQuery) {
  switch (query.memberScope) {
    case "joined":
      return { title: "本周新增匿名会员卡", records: metrics.joined };
    case "weekly":
      return { title: "本周入会时自报每周到店", records: metrics.weekly };
    case "weeklyPreference":
      return { title: "本周自报每周到店 · " + query.preference,
        records: metrics.weekly.filter(row => row.first.preference.label === query.preference) };
    case "current":
      return { title: "当前偏好 · " + query.preference,
        records: metrics.records.filter(row => row.current.preference.label === query.preference) };
    case "point":
      return { title: "点位累计新增匿名会员卡",
        records: metrics.records.filter(row => row.cardId === query.point) };
    default: return null;
  }
}

/** 点位和会员面板共享同一链接，翻页时保留门店及统计口径。 */
export function memberUrl(shop?: string, query: MemberQuery = {}) {
  const params = new URLSearchParams();
  if (shop) params.set("shop", shop);
  for (const [key, value] of Object.entries(query)) {
    if (value) params.set(key, value);
  }
  return "/merchant" + (params.size ? "?" + params.toString() : "") +
    (query.memberScope ? "#member-records" : "#member-preferences");
}
