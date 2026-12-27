/** 监控库独立只读，经营快照和工作台共用同一套门店、标定版本与质量检查。 */
import { join } from "node:path";
import { DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite";
import { cameraNames, displayRules, savedTree } from "../monitor/display";
import { analysisConfigSchema } from "../../domain/monitor-analytics";
import type { B1Window } from "../../domain/b1/evidence";
import type { TrafficEvidence, TrafficMetrics, TrafficSeries } from "../../domain/b1/traffic";
import { missingInterval, trafficPeriod as PERIOD } from "../../domain/traffic-display";

const EPS = 1e-5;
const floor = (seconds: number) => Math.floor(seconds / PERIOD) * PERIOD;

type Scope = Pick<TrafficSeries,"camera"|"cameraName"|"quality"|"revision"|"area"|"label">;
interface Bucket {
  start: number;
  valid_seconds: number;
  unknown_seconds: number;
  person_seconds: number;
  occupied_seconds: number;
  empty_seconds: number;
  count_histogram: string;
  entries: number;
  exits: number;
  uncertain: number;
}

function valid(row: Bucket, zone: boolean): boolean {
  const n = row.valid_seconds;
  if (!Number.isSafeInteger(row.start) || row.start % PERIOD !== 0 || !(n >= 0 && n <= PERIOD + EPS)) return false;
  if (!zone) return [row.entries,row.exits,row.uncertain].every(v => Number.isSafeInteger(v) && v >= 0);
  return row.person_seconds >= 0 && Number.isFinite(row.person_seconds) && row.occupied_seconds >= 0 &&
    row.empty_seconds >= 0 && Math.abs(row.occupied_seconds + row.empty_seconds - n) < EPS &&
    row.unknown_seconds >= 0 && n + row.unknown_seconds <= PERIOD + EPS;
}

function* buckets(query: StatementSync, params: SQLInputValue[], zone: boolean): Iterable<Bucket> {
  for (const raw of query.iterate(...params)) {
    // 仅选取上面约定的标量字段。两类记录的可用值由 zone 限定。
    const row = raw as unknown as Bucket;
    if (valid(row,zone)) yield row;
  }
}

/** 每次只处理一个机位的一个统计区。来源编号仅作关联键，不导出绑定、地址、图像或编号轨迹。 */
export function scanTraffic(source: DatabaseSync, root: string, shop: string, start: number, end: number,
  accept: (scope: Scope, records: Iterable<Bucket>) => void): "ready" | "unavailable" | "unconfigured" {
  let db: DatabaseSync | undefined;
  try {
    if (!source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_analytics'").get()) return "unconfigured";
    const config = source.prepare(`SELECT a.payload,a.owner FROM monitor_analytics a
      JOIN shops s ON s.id=a.shop AND s.owner=a.owner WHERE s.id=?`).get(shop);
    if (!config) return "unconfigured";
    const owner = String(config.owner);
    const all = analysisConfigSchema.parse(JSON.parse(String(config.payload))).cameras;
    const rules = displayRules(source, owner, shop,
      all.filter(r => r.enabled && r.revision > 0 && (r.door || r.zones.length)));
    const names = cameraNames(source, owner, shop, all.map(r => r.cameraId), savedTree(source, owner, shop));
    if (!rules.length) return "unconfigured";
    db = new DatabaseSync(join(root,"monitor","traffic.sqlite"), {readOnly:true});
    db.exec("PRAGMA busy_timeout=150; PRAGMA query_only=ON; BEGIN");
    const filter = "WHERE shop=? AND camera=? AND source=? AND revision=? AND quality=? AND start>=? AND start<?";
    const zones = db.prepare(`SELECT start,valid_seconds,unknown_seconds,person_seconds,occupied_seconds,empty_seconds,count_histogram
      FROM zone_occupancy_5m ${filter} AND area=? ORDER BY start`);
    const doors = db.prepare(`SELECT start,valid_seconds,entries,exits,uncertain FROM entrance_flow_5m ${filter} ORDER BY start`);
    for (const rule of rules) {
      const {cameraId:camera,sourceId,revision,quality} = rule;
      const cameraName = names.get(camera)!.name;
      const args = [shop,camera,sourceId,revision,quality,start,floor(end)];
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

class Total {
  private previous?: number;
  private interrupted = false;
  valid = 0;
  unknown = 0;
  person = 0;
  occupied = 0;
  histogram = new Map<number,number>();
  entries = 0;
  exits = 0;
  uncertain = 0;
  constructor(private zone:boolean) {}

  add(row: Bucket, continuous = false) {
    // 只在全天的原始连续序列中检查缺口。分时与同期筛选本身会跳过时段。
    if (continuous) {
      this.interrupted ||= missingInterval(this.previous, row.start) || row.valid_seconds === 0;
      this.previous = row.start;
    }
    this.valid += row.valid_seconds;
    if (!this.zone) {
      this.entries += row.entries;
      this.exits += row.exits;
      this.uncertain += row.uncertain;
      return;
    }
    this.unknown += row.unknown_seconds;
    this.person += row.person_seconds;
    this.occupied += row.occupied_seconds;
    const counts: Record<string,number> = JSON.parse(row.count_histogram);
    for (const [people, seconds] of Object.entries(counts)) {
      if (!Number.isSafeInteger(+people) || +people < 0 || !Number.isFinite(seconds) || seconds < 0) {
        throw new Error("人数分布无效");
      }
      this.histogram.set(+people,(this.histogram.get(+people) ?? 0) + seconds);
    }
  }

  metrics(): TrafficMetrics {
    const zone = this.zone && this.valid > 0, door = !this.zone && this.valid > 0;
    let p95People: number | null = null, seconds = 0;
    for (const [people,duration] of [...this.histogram].sort(([a],[b])=>a-b)) {
      seconds += duration;
      if (zone && seconds + 1e-7 >= this.valid * .95) { p95People = people; break; }
    }
    return {validSeconds:this.valid,unknownSeconds:this.unknown,...(this.interrupted ? {interrupted:true} : {}),
      personMinutes:zone?this.person/60:null, meanPeople:zone?this.person/this.valid:null,
      occupiedPercent:zone?this.occupied/this.valid*100:null,p95People,
      entries:door?this.entries:null,exits:door?this.exits:null,uncertain:door?this.uncertain:null};
  }
}

/** 同期按桶对齐，单边缺失、重画区域和只覆盖部分时刻均不参与变化计算。 */
export function trafficEvidence(source: DatabaseSync, root: string, shop: string, current: B1Window,
  previous: B1Window): TrafficEvidence | undefined {
  const from = Date.parse(current.start)/1000, to = floor(Date.parse(current.end)/1000);
  const before = Date.parse(previous.start)/1000, beforeEnd = floor(Date.parse(previous.end)/1000);
  const series: TrafficSeries[] = [];
  const status = scanTraffic(source,root,shop,before,to,(scope, records) => {
    const zone = !!scope.area;
    const now = new Total(zone), prior = new Total(zone);
    const matchedNow = new Total(zone), matchedPrior = new Total(zone);
    const baseline = new Map<number,Bucket>(), hours = new Map<number,Total>();
    for (const row of records) {
      if (row.start < beforeEnd) {
        prior.add(row,true);
        if (row.valid_seconds >= PERIOD-EPS) baseline.set(row.start-before,row);
      } else if (row.start >= from) {
        now.add(row,true);
        const hour = (Math.floor(row.start/3600)+8)%24;
        const part = hours.get(hour) ?? new Total(zone);
        part.add(row);
        hours.set(hour,part);
        const other = baseline.get(row.start-from);
        if (other && row.valid_seconds >= PERIOD-EPS && (zone || (!other.uncertain && !row.uncertain))) {
          matchedNow.add(row);
          matchedPrior.add(other);
        }
      }
    }
    series.push({...scope,current:now.metrics(),previous:prior.metrics(),
      hours:[...hours].sort(([a],[b])=>a-b).map(([hour,total])=>({hour,metrics:total.metrics()})),
      ...(matchedNow.valid ? {matched:{current:matchedNow.metrics(),previous:matchedPrior.metrics()}} : {})});
  });
  if (status === "unconfigured") return undefined;
  return {status,windowSeconds:to-from,series:status==="ready"?series:[]};
}
