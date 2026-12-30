/** 经营诊断的客流观测与聚合。工作台和经营工具共享五分钟区间、有效性、加权与同期规则，只有原始采集入口访问监控库。 */
import { join } from "node:path";
import { DatabaseSync, type StatementSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { cameraNames, displayRules, savedTree } from "../monitor/display";
import { analysisConfigSchema, type AnalysisRule } from "../../domain/monitor-analytics";
import { diagnosisWindows, type B1Window } from "../../domain/b1/evidence";
import type { TrafficEvidence, TrafficMetrics, TrafficSeries } from "../../domain/b1/traffic";
import { dayStart, missingInterval, trafficPeriod as PERIOD } from "../../domain/traffic-display";

/** 有效秒数由逐帧时长累加，允许微小浮点误差。 */
const EPS = 1e-5;

/** 可完整落入查询窗口的五分钟区间范围，起止为 UTC 秒，左闭右开。 */
export interface TrafficWindow {
  start: number;
  end: number;
}

/** 从经营查询窗口剔除两端被截断的五分钟区间，空窗不向前借用记录。 */
export function trafficWindow(window: Pick<B1Window, "start" | "end">): TrafficWindow {
  const end = Math.floor(Date.parse(window.end) / 1000 / PERIOD) * PERIOD;
  const start = Math.ceil(Date.parse(window.start) / 1000 / PERIOD) * PERIOD;
  return { start: Math.min(start, end), end };
}

/** 由快照生成时刻确定本周及此前两周可导出的区间，供采集与查询共同核对覆盖范围。 */
export function trafficSnapshotWindow(now: Date): TrafficWindow {
  const { previous } = diagnosisWindows("lastWeek", now);
  return trafficWindow({ start: previous.start, end: now.toISOString() });
}

/** 单店内经标定与质量核实的一个区域或门线，名称仅供展示。 */
export type TrafficScope = Pick<TrafficSeries, "camera" | "quality" | "revision" | "area" | "label"> & {cameraName: string};

/** 同一时段内的区域或门线记录。人数分布仅留在工作台，不随经营快照导出。 */
export type TrafficBucket = { start: number; valid_seconds: number } & (
  | { person_seconds: number; occupied_seconds: number; empty_seconds: number; unknown_seconds: number; count_histogram?: string }
  | { entries: number; exits: number; uncertain: number }
);

/** 校验 SQLite 测量值，拒绝把缺列、空值或字符串按数值零使用。 */
function nonnegative(value: SQLOutputValue): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 校验监控原库或快照的一条观测，按来源只交付对应的经营字段，无法核实的时段视为缺测。 */
export function trafficBucket(row: Record<string, SQLOutputValue>, zone: boolean): TrafficBucket | undefined {
  const { start, valid_seconds } = row;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start % PERIOD !== 0 ||
      !nonnegative(valid_seconds) || valid_seconds > PERIOD + EPS) return;
  if (!zone) {
    const { entries, exits, uncertain } = row;
    if (!nonnegative(entries) || !Number.isSafeInteger(entries) || !nonnegative(exits) || !Number.isSafeInteger(exits) ||
        !nonnegative(uncertain) || !Number.isSafeInteger(uncertain)) return;
    return { start, valid_seconds, entries, exits, uncertain };
  }
  const { person_seconds, occupied_seconds, empty_seconds, unknown_seconds, count_histogram } = row;
  if (!nonnegative(person_seconds) || !nonnegative(occupied_seconds) || !nonnegative(empty_seconds) ||
      !nonnegative(unknown_seconds) || Math.abs(occupied_seconds + empty_seconds - valid_seconds) >= EPS ||
      occupied_seconds > person_seconds + EPS || (valid_seconds === 0 && person_seconds !== 0) ||
      valid_seconds + unknown_seconds > PERIOD + EPS) return;
  return { start, valid_seconds, person_seconds, occupied_seconds, empty_seconds, unknown_seconds,
    ...(typeof count_histogram === "string" ? { count_histogram } : {}) };
}

/** 逐条读取已按门店和标定筛选的监控记录，向工作台与快照导出器提供校验后的观测。 */
function* buckets(query: StatementSync, params: SQLInputValue[], zone: boolean): Iterable<TrafficBucket> {
  for (const raw of query.iterate(...params)) {
    const row = trafficBucket(raw, zone);
    if (row) yield row;
  }
}

/** 每次只处理一个机位的一个统计区。来源编号仅作关联键，不导出绑定、地址、图像或编号轨迹。 */
export function scanTraffic(source: DatabaseSync, root: string, shop: string, start: number, end: number,
  accept: (scope: TrafficScope, records: Iterable<TrafficBucket>) => void): "ready" | "unavailable" | "unconfigured" {
  let db: DatabaseSync | undefined;
  try {
    if (!source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_analytics'").get()) return "unconfigured";
    const config = source.prepare(`SELECT a.payload,a.owner FROM monitor_analytics a
      JOIN shops s ON s.id=a.shop AND s.owner=a.owner WHERE s.id=?`).get(shop);
    if (!config) return "unconfigured";
    const owner = String(config.owner);
    const all = analysisConfigSchema.parse(JSON.parse(String(config.payload))).cameras;
    const rules = displayRules(source, owner, shop, all.filter(
      /** 只读取已启用、已标定且配置了统计对象的机位。 */
      (rule: AnalysisRule): boolean => rule.enabled && rule.revision > 0 && (!!rule.door || rule.zones.length > 0),
    ));
    const names = cameraNames(source, owner, shop, all.map(
      /** 保留原机位顺序以读取门店登记的名称。 */
      (rule: AnalysisRule): string => rule.cameraId,
    ), savedTree(source, owner, shop));
    if (!rules.length) return "unconfigured";
    db = new DatabaseSync(join(root,"monitor","traffic.sqlite"), {readOnly:true});
    db.exec("PRAGMA busy_timeout=150; PRAGMA query_only=ON; BEGIN");
    const filter = "WHERE shop=? AND camera=? AND source=? AND revision=? AND quality=? AND start>=? AND start<?";
    const zones = db.prepare(`SELECT start,valid_seconds,unknown_seconds,person_seconds,occupied_seconds,empty_seconds,count_histogram
      FROM zone_occupancy_5m ${filter} AND area=? ORDER BY start`);
    const doors = db.prepare(`SELECT start,valid_seconds,entries,exits,uncertain FROM entrance_flow_5m ${filter} ORDER BY start`);
    for (const rule of rules) {
      const {cameraId:camera,sourceId,revision,quality} = rule;
      const cameraName = names.get(camera)?.name;
      if (!cameraName) throw new Error("无法取得机位名称");
      const args = [shop,camera,sourceId,revision,quality,start,end];
      for (const {key:area,label} of rule.zones) {
        accept({camera,cameraName,revision,quality,area,label}, buckets(zones,[...args,area],true));
      }
      if (rule.door) accept({camera,cameraName,revision,quality,area:null,label:"门线"},buckets(doors,args,false));
    }
    return "ready";
  } catch {
    // 未安装、升级中或库不可用不能拖垮其他证据，也不能将读取了一半的结果交给模型。
    return "unavailable";
  } finally { db?.close(); }
}

/** 一个机位同一标定口径下的原始量累加器。只在读出指标时除以总有效秒数。 */
class Total {
  private readonly zone: boolean;
  private previous?: number;
  private interrupted = false;
  valid = 0;
  unknown = 0;
  person = 0;
  occupied = 0;
  histogram = new Map<number, number>();
  entries = 0;
  exits = 0;
  uncertain = 0;

  /** 指定区域或门线口径，使空序列和非本类指标保持未知。 */
  constructor(zone: boolean) {
    this.zone = zone;
  }

  /** 累加一段观测。仅在未按小时或同期筛选的原序列中检查采集中断。 */
  add(row: TrafficBucket, continuous: boolean = false): void {
    if (continuous) {
      this.interrupted ||= missingInterval(this.previous, row.start) || row.valid_seconds === 0;
      this.previous = row.start;
    }
    if ("unknown_seconds" in row) this.unknown += row.unknown_seconds;
    if (row.valid_seconds === 0) return;
    this.valid += row.valid_seconds;
    if ("entries" in row) {
      this.entries += row.entries;
      this.exits += row.exits;
      this.uncertain += row.uncertain;
      return;
    }
    this.person += row.person_seconds;
    this.occupied += row.occupied_seconds;
    if (row.count_histogram === undefined) return;
    const counts: unknown = JSON.parse(row.count_histogram);
    if (!counts || typeof counts !== "object" || Array.isArray(counts)) throw new Error("人数分布无效");
    for (const [people, seconds] of Object.entries(counts)) {
      if (!Number.isSafeInteger(+people) || +people < 0 || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        throw new Error("人数分布无效");
      }
      this.histogram.set(+people, (this.histogram.get(+people) ?? 0) + seconds);
    }
  }

  /** 从同一批有效观测生成在场、占用率、人数分布或过线指标，缺少分母时不推算。 */
  metrics(): TrafficMetrics {
    const zone = this.zone && this.valid > 0, door = !this.zone && this.valid > 0;
    let p95People: number | null = null, seconds = 0;
    for (const [people, duration] of [...this.histogram].sort(
      /** 由低到高累计各人数的观测秒数，求第 95 百分位。 */
      ([a]: [number, number], [b]: [number, number]): number => a - b,
    )) {
      seconds += duration;
      if (zone && seconds + 1e-7 >= this.valid * .95) { p95People = people; break; }
    }
    return {validSeconds:this.valid,unknownSeconds:this.unknown,...(this.interrupted ? {interrupted:true} : {}),
      personMinutes:zone?this.person/60:null, meanPeople:zone?this.person/this.valid:null,
      occupiedPercent:zone?this.occupied/this.valid*100:null,p95People,
      entries:door?this.entries:null,exits:door?this.exits:null,uncertain:door?this.uncertain:null};
  }
}

/** 按开始时间汇总一个固定机位、标定、质量和区域的序列。可选对比期需已校验为等长且同星期同时刻。 */
export function aggregateTraffic(records: Iterable<TrafficBucket>, zone: boolean, current: TrafficWindow,
  previous?: TrafficWindow, includeHourly: boolean = true, observed?: Set<number>): Pick<TrafficSeries, "current" | "previous" | "hours" | "matched"> {
  const now = new Total(zone), prior = new Total(zone);
  const matchedNow = new Total(zone), matchedPrior = new Total(zone);
  const baseline = new Map<number, TrafficBucket>(), hours = new Map<number, Total>();
  for (const row of records) {
    const complete = row.valid_seconds >= PERIOD - EPS && !("uncertain" in row && row.uncertain);
    if (previous && row.start >= previous.start && row.start < previous.end) {
      prior.add(row, true);
      if (complete) baseline.set(row.start - previous.start, row);
    } else if (row.start >= current.start && row.start < current.end) {
      now.add(row, true);
      if (includeHourly) {
        const hour = Math.floor((row.start - dayStart(row.start)) / 3600);
        const part = hours.get(hour) ?? new Total(zone);
        part.add(row);
        hours.set(hour, part);
      }
      const other = complete && baseline.get(row.start - current.start);
      // 跨店覆盖只登记完整区间。涉及两期时还需同一标定的对比期观测。
      if (observed && (previous ? other : complete)) observed.add(row.start);
      if (other) {
        matchedNow.add(row);
        matchedPrior.add(other);
      }
    }
  }
  const hourly: TrafficSeries["hours"] = [];
  for (let hour = 0; hour < 24; hour++) {
    const part = hours.get(hour);
    if (part) hourly.push({ hour, metrics: part.metrics() });
  }
  return { current: now.metrics(), previous: prior.metrics(), hours: hourly,
    ...(matchedNow.valid ? { matched: { current: matchedNow.metrics(), previous: matchedPrior.metrics() } } : {}) };
}

/** 工作台仅使用当前门店有效标定的两期汇总，异常时丢弃已读取的部分序列。 */
export function trafficEvidence(source: DatabaseSync, root: string, shop: string, current: B1Window,
  previous: B1Window): TrafficEvidence | undefined {
  const range = trafficWindow(current), prior = trafficWindow(previous);
  const series: TrafficSeries[] = [];
  const status = scanTraffic(source, root, shop, prior.start, range.end,
    /** 逐区域或门线汇总工作台证据，保留展示名和标定归属。 */
    (scope: TrafficScope, records: Iterable<TrafficBucket>): void => {
      series.push({ ...scope, ...aggregateTraffic(records, scope.area !== null, range, prior) });
    },
  );
  if (status === "unconfigured") return undefined;
  return { status, windowSeconds: range.end - range.start, series: status === "ready" ? series : [] };
}
