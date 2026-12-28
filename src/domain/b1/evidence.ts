/** 经营诊断的公开数据契约。统计区间统一为北京时间的左闭右开区间。 */
import type { TrafficEvidence } from "./traffic";
import type { A1Funnel } from "../a1/task";

export type B1Period = "week" | "lastWeek";

export interface B1Window {
  start: string;
  end: string;
  label: string;
}

export interface B1Fact {
  id: string;
  kind: "visits" | "time" | "feedback" | "tag" | "members";
  label: string;
  value: number;
  previous: number;
  unit: string;
  description: string;
  href: string;
  actionLabel: string;
  denominator?: number;
}

export interface B1Evidence {
  shopId: string;
  period: B1Period;
  asOf: string;
  current: B1Window;
  previous: B1Window;
  facts: B1Fact[];
  coverage: string[];
  funnel?: A1Funnel;
  traffic?: TrafficEvidence;
}

/** 经营同期按北京时间的整周偏移对齐，单位为毫秒。 */
export const diagnosisWeekMs = 7 * 86400_000;
/** 诊断和快照采用的北京时间相对 UTC 的毫秒偏移。 */
export const beijingOffsetMs = 8 * 3600_000;

/** 将系统已确认的时刻或 Unix 毫秒投影为工具可复用的北京时间，保留原时刻的毫秒精度。 */
export function businessTimestamp(value: string | number): string {
  const time = typeof value === "number" ? value : Date.parse(value);
  return new Date(time + beijingOffsetMs).toISOString().slice(0, -1) + "+08:00";
}

/** 从查询端点生成经营工具与模型上下文共用的北京时间区间，仍然含起点、不含终点。 */
export function businessWindow(range: Pick<B1Window, "start" | "end">): { 开始: string; 结束: string } {
  return { 开始: businessTimestamp(range.start), 结束: businessTimestamp(range.end) };
}

/** 本周截至诊断时刻与上周等长区间比较；上周整周与此前整周比较。 */
export function diagnosisWindows(period: B1Period, asOf: Date): { current: B1Window; previous: B1Window } {
  const local = new Date(asOf.getTime() + beijingOffsetMs);
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - (local.getUTCDay() + 6) % 7) - beijingOffsetMs;
  const start = period === "week" ? monday : monday - diagnosisWeekMs;
  const end = period === "week" ? asOf.getTime() : monday;
  /** 将统计端点转换成统一的 UTC 时间戳，标签只供展示。 */
  const window = (from: number, to: number, label: string): B1Window => ({
    start: new Date(from).toISOString(), end: new Date(to).toISOString(), label,
  });
  return {
    current: window(start, end, period === "week" ? "本周截至诊断时刻" : "上周整周"),
    previous: window(start - diagnosisWeekMs, end - diagnosisWeekMs, period === "week" ? "上周同期" : "上上周整周"),
  };
}

export const diagnosisTimeFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

const diagnosisDayFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone:"Asia/Shanghai",year:"numeric",month:"long",day:"numeric",
});

/** 将 Unix 毫秒转换为经营者可核对的北京时间，供区间标签与报告共用。 */
export function formatDiagnosisTimestamp(time: number): string {
  const date = new Date(time);
  const fraction = date.getUTCMilliseconds();
  return diagnosisTimeFormat.format(date) + (fraction ? "." + String(fraction).padStart(3, "0") : "");
}

/** 将查询用的左闭右开区间转换为经营者实际填写的北京时间和完整营业日期。 */
export function formatDiagnosisWindow(window:Pick<B1Window,"start"|"end">):string {
  const start=Date.parse(window.start),end=Date.parse(window.end);
  if(start===end)return "空区间（"+formatDiagnosisTimestamp(start)+"，尚未累计）";
  if(end<start || !Number.isFinite(start) || !Number.isFinite(end))return "时间范围无效";
  const day=86_400_000;
  if((start+beijingOffsetMs)%day===0 && (end+beijingOffsetMs)%day===0){
    const first=diagnosisDayFormat.format(start),last=diagnosisDayFormat.format(end-1);
    return first===last?first+"（全天）":first+"至"+last+"（含首尾两天）";
  }
  return formatDiagnosisTimestamp(start)+" 起，至 "+formatDiagnosisTimestamp(end)+" 之前";
}
