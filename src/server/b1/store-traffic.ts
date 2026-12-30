/**
 * B1 经营工具的客流查询。只消费已授权的只读快照，按店和标定拆分序列，
 * 将工作台共用的观测指标转成经营用语，不向模型公开关联键。
 */
import type { DatabaseSync } from "node:sqlite";
import { formatDiagnosisWindow, type B1Window } from "@/domain/b1/evidence";
import { trafficNote, type TrafficMetrics } from "@/domain/b1/traffic";
import { monitorIdSchema } from "@/domain/monitor";
import { analysisRuleSchema } from "@/domain/monitor-analytics";
import { metricChanges } from "./dataset-schema";
import { trafficPeriod, trafficQuality } from "@/domain/traffic-display";
import { displayLabel } from "./shop-snapshot";
import { result, shopQuery } from "./store-snapshot";
import {
  aggregateTraffic, trafficBucket, trafficSnapshotWindow, trafficWindow, type TrafficBucket, type TrafficWindow,
} from "./traffic";

/** 一次查询内一个机位和区域的序列，按时间排列，名称取最后一次登记值。 */
interface Observations {
  label: string;
  records: TrafficBucket[];
  incomplete: boolean;
}

/** 已完成标定分组的经营结果，不携带机位或区域的内部标识。 */
type Measurement = ReturnType<typeof aggregateTraffic> & { shop: string; label: string; complete: boolean };

/** 每家门店分别保留快照范围和本次可用性，防止把缺测门店当作零客流。 */
interface ShopCoverage {
  门店: string;
  快照时段: string | null;
  查询时段: string | null;
  对比时段?: string | null;
  状态: Parameters<typeof result>[0];
}

/** 汇总前保留各店的口径和覆盖限制，供区域、进出与同期三种工具投影。 */
interface TrafficRead {
  status: Parameters<typeof result>[0];
  measurements: Measurement[];
  limitations: string[];
  coverage: { 门店: ShopCoverage[]; 跨店共同观测分钟?: number };
}

/** 将 UTC 秒转成快照的标准时间字符串，供范围过滤和经营窗口展示。 */
function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** 按店取快照与请求的可查交集，空交集不读取。原始窗口仍用于对齐两期相同时间。 */
function intersect(snapshot: TrafficWindow, range: TrafficWindow): TrafficWindow | null {
  const start = Math.max(snapshot.start, range.start), end = Math.min(snapshot.end, range.end);
  return start < end ? { start, end } : null;
}

/** 把实际查询区间展示为北京时间，空值表示快照中没有可查询的完整区间。 */
function describe(window: TrafficWindow | null): string | null {
  return window && formatDiagnosisWindow({ start: iso(window.start), end: iso(window.end) });
}

/** 单店按固定标定键和起点顺序读取，内存只保留一个统计对象的观测。 */
function* observations(db: DatabaseSync, shopId: string, zone: boolean,
  ranges: (TrafficWindow | null)[]): Iterable<Observations> {
  const bounds: string[] = [], conditions: string[] = [];
  for (const range of ranges) {
    if (!range) continue;
    conditions.push("(start_utc>=? AND start_utc<?)");
    bounds.push(iso(range.start), iso(range.end));
  }
  if (!bounds.length) return;
  const fields = zone ? "zone_id,zone_label,person_seconds,occupied_seconds,empty_seconds,unknown_seconds" : "entries,exits,uncertain";
  const rows = shopQuery(db, zone ? "zone_occupancy_5m" : "entrance_flow_5m", shopId,
    "unixepoch(start_utc,'subsec') AS start,camera_id,camera_name,revision,quality,valid_seconds," + fields,
    "(" + conditions.join(" OR ") + ") ORDER BY camera_id,revision,quality," + (zone ? "zone_id," : "") + "start_utc", bounds);
  let key: string | undefined, group: Observations | undefined;
  for (const row of rows) {
    const identity = JSON.stringify([row.camera_id, row.revision, row.quality, row.zone_id]);
    if (key !== identity) {
      if (group) yield group;
      key = identity;
      group = undefined;
      if (!monitorIdSchema.safeParse(row.camera_id).success || !analysisRuleSchema.shape.quality.safeParse(row.quality).success ||
          typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision <= 0 ||
          (zone && !monitorIdSchema.safeParse(row.zone_id).success)) {
        yield { label: "", records: [], incomplete: true };
        continue;
      }
      group = { label: "", records: [], incomplete: false };
    }
    if (!group) continue;
    const record = trafficBucket(row, zone);
    if (!record) {
      group.incomplete = true;
      continue;
    }
    const camera = row.camera_name || (zone ? "门店机位" : "门店入口");
    group.label = zone ? camera + " · " + (row.zone_label || "区域") : String(camera);
    group.records.push(record);
  }
  if (group) yield group;
}

/** 逐店核对快照有效范围、按实际采集缺口判定覆盖并区分同名结果，任何跨店统计均不合并分母。 */
function readTraffic(db: DatabaseSync, shops: ReadonlyMap<string, string>, window: B1Window,
  options: { zone: boolean; includeHourly?: boolean; previous?: B1Window }): TrafficRead {
  const current = trafficWindow(window), previous = options.previous && trafficWindow(options.previous);
  const measurements: Measurement[] = [], coverage: ShopCoverage[] = [];
  const limitations = ["仅纳入完全落在查询时段内、已结束的五分钟区间。未采集或无法判断的时长不计入有效观测。"];
  const profile = db.prepare("SELECT refreshed_at_utc FROM store_profile WHERE shop_id=?");
  let hasMeasurements = false, partial = false;
  let common: Set<number> | undefined;
  for (const [shopId, shop] of shops) {
    const refreshed = profile.get(shopId)?.refreshed_at_utc;
    if (typeof refreshed !== "string" || !Number.isFinite(Date.parse(refreshed))) {
      coverage.push({ 门店: shop, 快照时段: null, 查询时段: null, ...(previous && { 对比时段: null }), 状态: "unavailable" });
      limitations.push(shop + "缺少快照生成时间，无法核实监控覆盖范围。");
      partial = true;
      common = new Set();
      continue;
    }
    const snapshot = trafficSnapshotWindow(new Date(refreshed));
    const range = intersect(snapshot, current), prior = previous ? intersect(snapshot, previous) : null;
    const outside = (previous ?? current).start < snapshot.start || current.end > snapshot.end;
    if (outside) limitations.push(shop + "的查询时段超出监控快照范围，仅有快照生成时本周及此前两个自然周的已结束区间。");
    let available = false, incomplete = outside;
    const observed = shops.size > 1 ? new Set<number>() : undefined;
    const labels = new Set<string>();
    for (const group of observations(db, shopId, options.zone, [prior, range])) {
      if (!group.records.length) {
        incomplete = true;
        continue;
      }
      const stats = aggregateTraffic(group.records, options.zone, current, previous, options.includeHourly === true, observed);
      const complete = !group.incomplete && trafficQuality(stats.current) === "ok" &&
        stats.current.validSeconds + 1e-5 >= current.end - current.start;
      incomplete ||= !complete;
      if (previous) {
        available ||= !!stats.matched;
        incomplete ||= !stats.matched || trafficQuality(stats.previous) !== "ok" ||
          stats.matched.current.validSeconds < stats.current.validSeconds ||
          stats.matched.previous.validSeconds < stats.previous.validSeconds;
      } else {
        if (!stats.current.validSeconds) continue;
        available = true;
      }
      const prefix = options.zone && shops.size > 1 ? shop + " · " : "";
      const label = prefix + displayLabel(group.label, labels);
      measurements.push({ shop, label, complete, ...stats });
    }
    if (observed) {
      if (!common) common = observed;
      else for (const start of common) if (!observed.has(start)) common.delete(start);
    }
    if (!available) limitations.push(shop + (previous ? "没有可完整配对的同期观测。" : "在该时段没有有效观测。"));
    else if (incomplete) limitations.push(shop + "仅有部分可用记录，请按各项实际观测时长解读。");
    hasMeasurements ||= available;
    partial ||= !available || incomplete;
    coverage.push({ 门店: shop, 快照时段: describe(snapshot), 查询时段: describe(range), ...(previous && { 对比时段: describe(prior) }),
      状态: !available ? "unavailable" : incomplete ? "partial" : "ready" });
  }
  const shared = shops.size > 1 && common ? common.size * trafficPeriod : undefined;
  if (shared !== undefined && (partial || shared < current.end - current.start)) {
    limitations.push(shared ? "共同观测只要求各店至少一处有效。各行时段可能不同，不按这些汇总跨店排名。"
      : "各店没有共同的完整观测时段，保留各店独立记录，不能跨店排名。");
  }
  return { status: !hasMeasurements ? "unavailable" : partial ? "partial" : "ready", measurements, limitations,
    coverage: { 门店: coverage, 跨店共同观测分钟: shared === undefined ? undefined : shared / 60 } };
}

/** 在展示边界舍入，不改变计算使用的有效秒数或两期差值。 */
function round(value: number, digits: number = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 将区域汇总转换为可核对的经营指标，分时与全窗使用相同单位。 */
function zoneMetrics(metrics: TrafficMetrics): { 平均在场人数: number | null; 有人时段占比: number | null; 观测分钟: number } {
  return {
    平均在场人数: metrics.meanPeople === null ? null : round(metrics.meanPeople, 2),
    有人时段占比: metrics.occupiedPercent === null ? null : round(metrics.occupiedPercent),
    观测分钟: round(metrics.validSeconds / 60),
  };
}

/** 读取授权门店的区域观测和可选的北京时间分时指标，缺失小时不补零。 */
export function trafficSummary(db: DatabaseSync, shops: ReadonlyMap<string, string>, window: B1Window, includeHourly: boolean): string {
  const { status, measurements, limitations, coverage } = readTraffic(db, shops, window, { zone: true, includeHourly });
  const data = [];
  for (const { shop, label, current, hours, complete } of measurements) {
    const hourly = [];
    for (const { hour, metrics } of hours) {
      if (metrics.validSeconds > 0) hourly.push({ 时段: String(hour).padStart(2, "0") + ":00", ...zoneMetrics(metrics) });
    }
    data.push({ 门店: shop, 区域: label, ...zoneMetrics(current), 状态: complete ? "ready" : "partial", 按小时: hourly });
  }
  const summary = data.length ? "观察到 " + data.length + " 个区域在北京时间" + formatDiagnosisWindow(window) + "的在场情况。"
    : "该时段没有可用的店内区域客流记录。";
  return result(status, summary, data, [...limitations, trafficNote], coverage);
}

/** 仅从同一标定下两期都完整有效的时段计算变化。保留单边观测的不可比原因，不生成变化数字。 */
export function compareTraffic(db: DatabaseSync, shops: ReadonlyMap<string, string>, current: B1Window, previous: B1Window): string {
  const { status, measurements, limitations, coverage } = readTraffic(db, shops, current, { zone: true, previous });
  const data = [];
  let comparable = 0;
  for (const { shop, label, matched } of measurements) {
    if (!matched || matched.current.meanPeople === null || matched.previous.meanPeople === null) {
      data.push({ 门店: shop, 区域: label, 可比较: false });
      continue;
    }
    comparable++;
    const now = zoneMetrics(matched.current), prior = zoneMetrics(matched.previous);
    data.push({ 门店: shop, 区域: label, 可比较: true, 共同观测分钟: now.观测分钟,
      本期平均在场人数: now.平均在场人数, 对比期平均在场人数: prior.平均在场人数,
      变化人数: round(matched.current.meanPeople - matched.previous.meanPeople, 2),
      本期有人时段占比: now.有人时段占比, 对比期有人时段占比: prior.有人时段占比 });
  }
  const summary = comparable ? "有 " + comparable + " 个区域具备同期完整记录，可以比较变化。"
    : "两期缺少相同星期同时段的完整记录，暂不能比较客流变化。";
  return result(status, formatDiagnosisWindow(previous) + " 与 " + formatDiagnosisWindow(current) + "（北京时间）。" + summary, data, [...limitations, "只比较同机位、同口径且双方均完整有效的时段。", trafficNote], coverage);
}

/** 分入口报告已确认的过线人次，方向全部未知时仅说明限制，不推断零进出。 */
export function entranceFlow(db: DatabaseSync, shops: ReadonlyMap<string, string>, window: B1Window): string {
  const { status, measurements, limitations, coverage } = readTraffic(db, shops, window, { zone: false });
  const data = [];
  let hasConfirmed = false;
  for (const { shop, label, current } of measurements) {
    const reliable = current.uncertain === 0;
    const confirmed = trafficQuality(current) !== "unreliable";
    hasConfirmed ||= confirmed;
    data.push({ 门店: shop, 入口: label, 可靠: reliable, 观测分钟: round(current.validSeconds / 60),
      ...(confirmed ? { 进入人次: current.entries, 离开人次: current.exits } : {}),
      ...(!reliable ? { 提示: confirmed ? "部分进出方向无法确认，仅列已确认人次。" : "入口方向无法确认，暂不能判断进出人数。" } : {}) });
  }
  const summary = !data.length ? "该时段没有可用的入口进出记录。"
    : hasConfirmed ? "各入口按实际观测时段列出已确认的进出情况。" : "入口方向无法确认，暂不能判断进出人数。";
  return result(status, formatDiagnosisWindow(window) + "（北京时间）。" + summary, data, [...limitations, "进出为过线人次，不代表独立顾客数。方向识别不稳定时不比较进出趋势。"], coverage);
}

/** 两期只比较同一入口共同有效的五分钟区间。方向未确认、机位标定变化和单边有值均不补零。 */
export function compareEntrances(db: DatabaseSync, shops: ReadonlyMap<string, string>, current: B1Window, previous: B1Window): string {
  const { status, measurements, limitations, coverage } = readTraffic(db, shops, current, { zone: false, previous });
  const rows = [];
  let comparable = 0;
  for (const { shop, label, matched } of measurements) {
    const identity = { 门店: shop, 入口: label };
    if (!matched) {
      rows.push({ ...identity, 可比较: false, 共同有效分钟: 0 });
      continue;
    }
    comparable++;
    const before = matched.previous, after = matched.current;
    const incoming = metricChanges(before.entries, after.entries), outgoing = metricChanges(before.exits, after.exits);
    rows.push({ ...identity, 可比较: true, 共同有效分钟: round(after.validSeconds / 60),
      上期进店人次: before.entries, 本期进店人次: after.entries, 进店变化人次: incoming.change, 进店变化率百分数: incoming.relativeChangePercent,
      上期出店人次: before.exits, 本期出店人次: after.exits, 出店变化人次: outgoing.change, 出店变化率百分数: outgoing.relativeChangePercent });
  }
  const summary = comparable ? "有 " + comparable + " 个入口可按共同有效时段比较进出人次。" : "两期没有可比较的入口记录。";
  limitations.push("仅比较相同星期、时刻与标定下方向明确的完整区间。过线人次不能换算为独立顾客数，基数为零时变化率未知。");
  return result(status, formatDiagnosisWindow(previous) + " 与 " + formatDiagnosisWindow(current) + "（北京时间）。" + summary, { 入口对比: rows }, limitations, coverage);
}
