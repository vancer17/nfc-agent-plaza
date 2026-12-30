/**
 * B1 只读经营工具。会话提供授权门店与统计截止，模型只能在范围内选择查询时间。
 * 对外时间均为左闭右开，客流和经营记录分别按自身来源的粒度核算。
 */
import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { businessTimestamp, businessWindow, diagnosisWeekMs, diagnosisWindows, formatDiagnosisTimestamp, type B1Window } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import { trafficPeriod } from "@/domain/traffic-display";
import { ShopError } from "@/server/shops/http";
import type { StoreContext } from "./run-snapshot";
import { result, shopQuery, withStoreSnapshot } from "./store-snapshot";
import { measureIntervals, readBusinessRecords } from "./store-records";
import * as traffic from "./store-traffic";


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
/** 经营记录支持相邻日期等长比较，无需满足监控同星期的配对限制。 */
export const recordsRangeSchema = timeRangeSchema.extend({
  previousStart: timestamp.optional().describe("可选的对比期开始（含），与 previousEnd 一起提供。"),
  previousEnd: timestamp.optional().describe("对比期结束（不含），与本期等长且在本期之前，可以比较相邻自然日。"),
});
export const trafficRangeSchema = timeRangeSchema.extend({
  includeHourly: z.boolean().optional().describe("是否返回按小时的观测，默认返回。"),
});
export const compareRangeSchema = z.strictObject({
  target: z.enum([
    /** 区域在场人数，沿用原默认口径。 */
    "zone",
    /** 入口进出人次。 */
    "entrance",
  ]).optional().describe("默认 zone 比较区域，entrance 比较入口。"),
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
]);

export const overviewSchema = z.strictObject({
  cursor: z.string().min(1).max(96).optional().describe("概况有下一页时，原样传回本次查询返回的下一页凭据。"),
});

/** 当前尝试的独立工具密钥绑定唯一只读快照、统计截止和授权门店。位置不携带门店键或填报字段。 */
function pageCursor(token: string, shop: number, offset: number): string {
  const position = shop + "." + offset;
  return position + "." + createHmac("sha256", token).update(position).digest("base64url");
}

/** 返回本轮可查门店与实际填报区间。跨店不读定位资料，按门店和店内记录位置续读。 */
export function storeOverview(token: string, { cursor }: z.infer<typeof overviewSchema> = {}): string {
  return withStoreSnapshot(token,
    /** 从已核对归属的快照读取概况，分别标注会话截止与快照生成时刻。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string => {
      const windows = diagnosisWindows(context.period, new Date(context.asOf));
      const [firstShop, skip] = cursor ? cursor.split(".").map(Number) : [0, 0];
      if (cursor !== undefined && cursor !== pageCursor(token, firstShop, skip)) {
        throw new ShopError(422, "概况续页凭据无效，请使用本轮返回的下一页凭据。");
      }
      const profiles = [], available = [];
      // 单页限制查询条数，按 UTF-8 实际开销给摘要、区间、凭据与回执元信息预留空间。
      let remaining = executionLimits.receiptBytes - 2048, rows = 40;
      let next: string | undefined, monitored = false, index = -1;
      const address = context.groupKey === undefined ? ",registered_address" : "";
      const profile = db.prepare("SELECT category,business_hours,refreshed_at_utc" + address + " FROM store_profile WHERE shop_id=?");
      const latestStart = new Date(Date.parse(context.asOf) - trafficPeriod * 1000).toISOString();
      for (const [id, name] of shops) {
        index++;
        if (index < firstShop) continue;
        const offset = index === firstShop ? skip : 0;
        const info = profile.get(id);
        if (!info) throw new ShopError(409, "门店范围已变化，请刷新后重试。");
        const details = {
          门店: name, 业态: info.category, 营业时间: info.business_hours, 快照生成时间: businessTimestamp(String(info.refreshed_at_utc)),
          ...(context.groupKey === undefined ? { 地址: info.registered_address } : {}),
        };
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
        const range = first && last ? {
          开始: businessTimestamp(first), 结束: businessTimestamp(Date.parse(last) + trafficPeriod * 1000),
        } : null;
        const saved = { 名称: "经营者填报数据", 可用: false };
        sources.push(saved);
        const store = { 门店: name, 数据项: sources, 监控记录范围: range };
        remaining -= Buffer.byteLength(JSON.stringify([details, store])) + 32;
        if (remaining <= 0 || !rows) {
          next = pageCursor(token, index, offset);
          break;
        }
        const intervals = [];
        for (const interval of measureIntervals(db, id, context.asOf, windows, offset, rows + 1)) {
          remaining -= Buffer.byteLength(JSON.stringify(interval)) + 1;
          if (remaining < 0 || !rows) {
            next = pageCursor(token, index, offset + intervals.length);
            break;
          }
          intervals.push(interval);
          rows--;
        }
        if (next && !intervals.length) break;
        saved.可用 = intervals.length > 0;
        monitored ||= range !== null;
        profiles.push(details);
        available.push({ ...store, 填报区间: intervals });
        if (next) break;
      }
      if (!profiles.length) throw new ShopError(413, "单项门店概况过长，无法返回。");
      const limitations = ["填报区间按结束时间倒序列示，重叠或口径不同的记录不能直接合并。"];
      limitations.push(monitored ? "监控记录起止不代表连续采集。" : "本页门店在统计截止前没有可用的监控汇总记录。");
      const truncated = Boolean(cursor || next);
      if (truncated) limitations.push(next ? "本页只展示部分目录，后面还有记录。" : "这是最后一页，前页的目录未重复列出。");
      const cutoff = businessTimestamp(context.asOf);
      const scope = shops.size === 1 ? profiles[0].门店 : "获准查看 " + shops.size + " 家门店，本页列出 " + profiles.length + " 家";
      return result(truncated ? "partial" : "ready", scope + "。统计截止（北京时间）" + formatDiagnosisTimestamp(Date.parse(context.asOf)) + "。", {
        门店: profiles, 统计截止时间: cutoff, 可用数据: available, 下一页: next,
        工具默认区间: { 本期: businessWindow(windows.current), 对比期: businessWindow(windows.previous) },
      }, limitations, undefined, truncated);
    },
  );
}

/** 按本轮有效窗口查询区域观测，可同时返回分时统计。 */
export function trafficSummary(token: string, input: z.infer<typeof trafficRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 将归属已验证的快照和完整时间参数交给区域统计。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string =>
      traffic.trafficSummary(db, shops, resolveRange(input, context), input.includeHourly !== false),
  );
}

/** 在同一授权快照内比较两个可对齐时段的完整观测。 */
export function compareTraffic(token: string, input: z.infer<typeof compareRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 在读取客流序列之前拒绝时段错配。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string => {
      const { current, previous } = resolveCompare(input, context);
      return input.target === "entrance" ? traffic.compareEntrances(db, shops, current, previous)
        : traffic.compareTraffic(db, shops, current, previous);
    },
  );
}

/** 查询指定窗口内各入口独立观测到的过线人次。 */
export function entranceFlow(token: string, input: z.infer<typeof timeRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 复核时段后将本轮授权门店交给入口统计。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string =>
      traffic.entranceFlow(db, shops, resolveRange(input, context)),
  );
}

/** 按每个来源实际能提供的时间粒度读取本轮门店的经营记录。 */
export function businessRecords(token: string, input: z.infer<typeof recordsRangeSchema>): string {
  return withStoreSnapshot(token,
    /** 在当前读事务内按规范化时段筛选经营来源。 */
    (db: DatabaseSync, shops: ReadonlyMap<string, string>, context: StoreContext): string => {
      const window = resolveRange(input, context);
      let previous: B1Window | undefined;
      if (input.previousStart !== undefined || input.previousEnd !== undefined) {
        previous = resolveRange({ start: input.previousStart, end: input.previousEnd }, context);
        if (previous.end > window.start || Date.parse(window.end) - Date.parse(window.start) !==
          Date.parse(previous.end) - Date.parse(previous.start)) throw new ShopError(422, "对比期须早于本期，两期等长且不重叠。");
      }
      return readBusinessRecords(db, shops, window, context.asOf, previous);
    },
  );
}
