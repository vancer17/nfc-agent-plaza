/** 按日识别采集中的整段缺口。首尾没有记录的时间可能尚未营业，不作缺测判断。 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { AnalysisConfig, AnalysisSnapshot } from "../../domain/monitor-analytics";
import { dayStart, missingInterval, trafficQuality } from "../../domain/traffic-display";
import { shopDataRoot } from "../shops/store";

interface DayStatus {
  interrupted: boolean;
  uncertain: number;
  seconds: number;
}

function readToday(shop: string, config: AnalysisConfig, since: number) {
  const result = new Map<string, DayStatus>();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(shopDataRoot(), "monitor", "traffic.sqlite"), { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=0; BEGIN");
    const filter = "WHERE shop=? AND camera=? AND source=? AND revision=? AND quality=? AND start>=? AND start<?";
    const records = db.prepare(`SELECT start,valid_seconds FROM heat_5m ${filter} ORDER BY start`);
    const gate = db.prepare(`SELECT sum(uncertain) AS unresolved FROM entrance_flow_5m ${filter}`);
    for (const rule of config.cameras) {
      if (!rule.door && !rule.zones.length) continue;
      const args = [shop, rule.cameraId, rule.sourceId, rule.revision, rule.quality, since, since + 86400];
      let previous: number | undefined, interrupted = false, seconds = 0;
      for (const record of records.iterate(...args)) {
        const start = Number(record.start);
        interrupted ||= missingInterval(previous, start);
        seconds += Number(record.valid_seconds);
        previous = start;
      }
      const uncertain = rule.door ? Number(gate.get(...args)?.unresolved ?? 0) : 0;
      result.set(rule.cameraId, { interrupted, seconds, uncertain });
    }
  } catch {
    // 旧库、升级中或暂时忙时不阻塞视频与分析。没有证据时不给出方向可靠性判断。
    result.clear();
  } finally { db?.close(); }
  return result;
}

/** 每个已授权订阅独立缓存，不跨店或跨修订复用。只发送状态，不外发历史行。 */
export function todayIndicators(shop: string) {
  let previousDay = -1, version = -1, expires = 0;
  let observations = new Map<string, DayStatus>();
  return (config: AnalysisConfig, snapshot: AnalysisSnapshot) => {
    if (!snapshot.items.some(item => item.status === "ok" && item.summary)) return;
    const now = Date.now(), today = dayStart(now / 1000);
    if (now >= expires || previousDay !== today || version !== config.version) {
      observations = readToday(shop, config, today);
      expires = now + 30_000;
      previousDay = today;
      version = config.version;
    }
    for (const item of snapshot.items) {
      if (item.status !== "ok" || !item.summary) continue;
      const data = observations.get(item.cameraId);
      const summary = item.summary;
      if (data?.interrupted) summary.interrupted = true;
      if (!config.cameras.some(c => c.cameraId === item.cameraId && c.door)) continue;
      // 有实测进出时可保留已确认的人次。汇总不可读时不把零解读为可靠的零客流。
      if (!data) {
        summary.doorStatus = summary.entries || summary.exits ? "partial" : "empty";
        continue;
      }
      summary.doorStatus = trafficQuality({
        validSeconds: Math.max(data.seconds, item.dayHeat?.validSeconds ?? 0),
        entries: summary.entries, exits: summary.exits, uncertain: data.uncertain,
      });
    }
  };
}
