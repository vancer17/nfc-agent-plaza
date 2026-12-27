/** 商户端与诊断依据共用同一套展示口径。时间单位为秒，累计停留的输入为人分钟。 */
export const trafficPeriod = 5 * 60;
const day = 86400;
export function dayStart(at: number) {
  return Math.floor((at + 8 * 3600) / day) * day - 8 * 3600;
}

export function missingInterval(previous: number | undefined, start: number) {
  return previous !== undefined && start - previous >= 2 * trafficPeriod && dayStart(previous) === dayStart(start);
}

export const trafficStates = ["empty", "collecting", "unreliable", "partial", "ok"] as const;
export type TrafficQuality = typeof trafficStates[number];

interface Observation {
  validSeconds: number;
  interrupted?: boolean;
  entries?: number | null;
  exits?: number | null;
  uncertain?: number | null;
}

/** 缺测只按实际采集中的缺口判断。未开店、首次启用前和短时遮挡不单独报警。 */
export function trafficQuality(m: Observation): TrafficQuality {
  if (!(m.validSeconds > 0)) return "empty";
  if (m.uncertain && !m.entries && !m.exits) return "unreliable";
  if (m.validSeconds < trafficPeriod) return "collecting";
  if (m.interrupted || m.uncertain) return "partial";
  return "ok";
}

const messages: Record<TrafficQuality, string> = {
  empty: "暂无数据", collecting: "数据积累中", unreliable: "进出统计暂不可靠",
  partial: "部分时段缺少数据", ok: "",
};

export function trafficMessage(status: TrafficQuality): string {
  return messages[status];
}

const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export function formatPersonMinutes(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes) || minutes < 0) return "—";
  if (minutes >= 60) return decimal.format(minutes / 60) + " 人小时";
  return (minutes > 0 && minutes < .05 ? "<0.1" : decimal.format(minutes)) + " 人分钟";
}
