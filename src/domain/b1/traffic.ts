/** 经营诊断只接收匿名时间汇总。没有有效观测时不能把空值换成零。 */
export interface TrafficMetrics {
  validSeconds: number;
  unknownSeconds: number;
  /** 同一天内有完整的采集中断，或某时段完全无法判断位置。 */
  interrupted?: boolean;
  personMinutes: number | null;
  meanPeople: number | null;
  occupiedPercent: number | null;
  p95People: number | null;
  entries: number | null;
  exits: number | null;
  uncertain: number | null;
}

export interface TrafficSeries {
  camera: string;
  cameraName?: string;
  revision: number;
  quality: string;
  area: string | null;
  label: string;
  current: TrafficMetrics;
  previous: TrafficMetrics;
  /** 按北京时间小时合并本期内的同一时段，未观测的小时不生成零值。 */
  hours: { hour: number; metrics: TrafficMetrics }[];
  /** 两期同星期、同时刻且整段有效的五分钟区间。 */
  matched?: { current: TrafficMetrics; previous: TrafficMetrics };
}

export interface TrafficEvidence {
  status: "ready" | "unavailable";
  /** 统计窗口内已经结束的五分钟区间总秒数，含未覆盖的时间。 */
  windowSeconds: number;
  series: TrafficSeries[];
}

export const trafficNote = "仅统计有记录的时段。不同画面或区域可能重叠，人数可能包含员工，不能直接相加或推算独立顾客数。";

export function trafficLabel(s: TrafficSeries): string {
  return s.cameraName ? s.cameraName + " · " + s.label : s.label;
}
