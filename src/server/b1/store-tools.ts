/**
 * B1 只读经营工具。会话提供授权门店与统计截止，模型只能在范围内选择查询时间。
 * 对外时间均为左闭右开，客流和经营记录分别按自身来源的粒度核算。
 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { diagnosisWeekMs, diagnosisWindows, formatDiagnosisWindow, type B1Window } from "@/domain/b1/evidence";
import { trafficPeriod } from "@/domain/traffic-display";
import { ShopError } from "@/server/shops/http";
import type { StoreContext } from "./store-access";
import { result, shopQuery, withStoreSnapshot } from "./store-snapshot";
import { readBusinessRecords } from "./store-records";
import * as traffic from "./store-traffic";

export { storeToolHeader, storeToolServer } from "./store-access";

const instant = z.union([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true, precision: -1 })]);

/** 工具与直接服务调用均接受带时区的 ISO 时间，含精确到分钟的经营者输入。 */
function validTimestamp(value: string): boolean {
  return instant.safeParse(value).success && Number.isFinite(Date.parse(value));
}

const timestamp = z.string().refine(validTimestamp, "请使用带 Z 或时区偏移的 ISO 时间。");
export const timeRangeSchema = z.strictObject({
  start: timestamp.optional().describe("默认使用会话本期。自定义起点（含）与 end 同时提供，均使用带时区的 ISO 时间，北京时间用 +08:00。"),
  end: timestamp.optional().describe("不含终点，不超过本轮统计截止时间。"),
});
export const trafficRangeSchema = timeRangeSchema.extend({
  includeHourly: z.boolean().optional().describe("是否返回按小时的观测，默认返回。"),
});
export const compareRangeSchema = z.strictObject({
  currentStart: timestamp.optional().describe("本期起点（含）。自定义比较须提供四个带时区的 ISO 时间，北京时间用 +08:00。"),
  currentEnd: timestamp.optional().describe("本期排他终点，不超过本轮统计截止时间。"),
  previousStart: timestamp.optional().describe("对比期起点，应早于本期整周数，按北京时间对齐。"),
  previousEnd: timestamp.optional().describe("对比期排他终点，两期等长且不重叠。"),
});

/** 按已授权会话恢复默认窗口，显式输入必须同时指定两个有时区的有效端点。 */
function resolveRange(input: z.infer<typeof timeRangeSchema>, context: StoreContext): B1Window {
  if (input.start === undefined && input.end === undefined) {
    return diagnosisWindows(context.period, new Date(context.asOf)).current;
  }
  if (!input.start || !input.end) throw new ShopError(422, "请同时提供开始和结束时间。");
  if (!validTimestamp(input.start) || !validTimestamp(input.end)) {
    throw new ShopError(422, "开始和结束时间都需要明确时区。");
  }
  const start = Date.parse(input.start), end = Date.parse(input.end);
  if (end <= start) throw new ShopError(422, "时间范围无效。");
  if (end > Date.parse(context.asOf)) throw new ShopError(422, "结束时间不能超过本轮统计截止时间。");
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString(), label: "指定时段" };
}

/** 将两期规范为同一时标，验证对比期在前、等长且同星期同时刻，避免错位配对。 */
function resolveCompare(
  input: z.infer<typeof compareRangeSchema>, context: StoreContext,
): { current: B1Window; previous: B1Window } {
  const { currentStart, currentEnd, previousStart, previousEnd } = input;
  if (currentStart === undefined && currentEnd === undefined && previousStart === undefined && previousEnd === undefined) {
    return diagnosisWindows(context.period, new Date(context.asOf));
  }
  if (!currentStart || !currentEnd || !previousStart || !previousEnd) {
    throw new ShopError(422, "比较时请完整提供两期的开始和结束时间。");
  }
  const current = resolveRange({ start: currentStart, end: currentEnd }, context);
  const previous = resolveRange({ start: previousStart, end: previousEnd }, context);
  const offset = Date.parse(current.start) - Date.parse(previous.start);
  if (offset !== Date.parse(current.end) - Date.parse(previous.end)) throw new ShopError(422, "两个时段长度必须一致。");
  if (Date.parse(previous.end) > Date.parse(current.start) || offset % diagnosisWeekMs !== 0) {
    throw new ShopError(422, "对比期须在本期之前，且按北京时间对齐相同星期和时刻。");
  }
  return { current, previous };
}

/** 经营快照中可对经营者展示的数据来源，不向工具响应透传内部表名。 */
const labels = new Map<string, string>([
  /** 摄像头区域的在场观测。 */
  ["zone_occupancy_5m", "店内区域客流"],
  /** 入口门线的过线记录。 */
  ["entrance_flow_5m", "入口客流"],
  /** 点位匿名访问。 */
  ["entry_activity", "点位访问"],
  /** 店内反馈提交。 */
  ["feedback_activity", "顾客反馈"],
  /** 首次入会。 */
  ["member_activity", "会员入会"],
  /** 主动启动的评价任务。 */
  ["task_activity", "评价任务"],
  /** 经营者补录的指标。 */
  ["merchant_measures", "经营者填报数据"],
]);

/** 返回本轮可查门店与分店数据来源。跨店只提供经营信息，不读取地址和定位资料。 */
export function storeOverview(token: string | null): string {
  return withStoreSnapshot(token,
    /** 从已核对归属的快照读取概况，分别标注会话截止与快照生成时刻。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string => {
      const windows = diagnosisWindows(context.period, new Date(context.asOf));
      const profiles = [], available = [];
      const address = context.groupKey === undefined ? ",registered_address" : "";
      const profile = db.prepare("SELECT category,business_hours,refreshed_at_utc" + address + " FROM store_profile WHERE shop_id=?");
      const latestStart = new Date(Date.parse(context.asOf) - trafficPeriod * 1000).toISOString();
      let hasTraffic = false;
      for (const [id, name] of shops) {
        const info = profile.get(id);
        if (!info) throw new ShopError(409, "门店范围已变化，请刷新后重试。");
        profiles.push({
          门店: name, 业态: info.category, 营业时间: info.business_hours, 快照生成时间: info.refreshed_at_utc,
          ...(context.groupKey === undefined ? { 地址: info.registered_address } : {}),
        });
        const sources = [];
        for (const row of shopQuery(db, "coverage", id, "source_name,available", "1")) {
          const label = labels.get(String(row.source_name));
          if (label) sources.push({ 名称: label, 可用: Boolean(row.available) });
        }
        let first: string | undefined, last: string | undefined;
        for (const table of ["zone_occupancy_5m", "entrance_flow_5m"] as const) {
          for (const row of shopQuery(db, table, id, "MIN(start_utc) first, MAX(start_utc) last",
            "start_utc<=? AND valid_seconds>0", [latestStart])) {
            if (row.first && (!first || String(row.first) < first)) first = String(row.first);
            if (row.last && (!last || String(row.last) > last)) last = String(row.last);
          }
        }
        const range = first && last ? { 开始: first, 结束: new Date(Date.parse(last) + trafficPeriod * 1000).toISOString() } : null;
        hasTraffic ||= range !== null;
        available.push({ 门店: name, 数据项: sources, 监控记录范围: range });
      }
      return result("ready", "可查看 " + shops.size + " 家门店的经营信息，当前门店为" +
        [...shops.values()].join("、") + "。统计时段为" + formatDiagnosisWindow(windows.current) + "。", {
        门店: profiles, 统计截止时间: context.asOf, 可用数据: available,
        经营时段: { 本期: formatDiagnosisWindow(windows.current), 对比期: formatDiagnosisWindow(windows.previous) },
      }, [hasTraffic ? "监控记录起止不代表连续采集，各店以实际观测为准。" : "当前没有可用的监控汇总记录。"]);
    },
  );
}

/** 按本轮有效窗口查询区域观测，可同时返回分时统计。 */
export function trafficSummary(token: string | null, input: z.infer<typeof trafficRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 将归属已验证的快照和完整时间参数交给区域统计。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string =>
      traffic.trafficSummary(db, shops, resolveRange(input, context), input.includeHourly !== false),
  );
}

/** 在同一授权快照内比较两个可对齐时段的完整观测。 */
export function compareTraffic(token: string | null, input: z.infer<typeof compareRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 在读取客流序列之前拒绝时段错配。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string => {
      const { current, previous } = resolveCompare(input, context);
      return traffic.compareTraffic(db, shops, current, previous);
    },
  );
}

/** 查询指定窗口内各入口独立观测到的过线人次。 */
export function entranceFlow(token: string | null, input: z.infer<typeof timeRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 复核时段后将本轮授权门店交给入口统计。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string =>
      traffic.entranceFlow(db, shops, resolveRange(input, context)),
  );
}

/** 按每个来源实际能提供的时间粒度读取本轮门店的经营记录。 */
export function businessRecords(token: string | null, input: z.infer<typeof timeRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 在当前读事务内按规范化时段筛选经营来源。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string =>
      readBusinessRecords(db, shops, resolveRange(input, context)),
  );
}
