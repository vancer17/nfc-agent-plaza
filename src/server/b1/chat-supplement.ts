/** B1 补录在受理事务中生成本轮依据。仅明确勾选的数值进入经营资料，模型无权替商户写入。 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { businessWindow, diagnosisWindows, type B1Period } from "@/domain/b1/evidence";
import { supplementDefinition, type Supplement } from "@/domain/b1/supplement";
import { ShopError } from "@/server/shops/http";
import { metricChanges } from "./dataset-schema";

/** 提交时固定的填报原件，字段与经营记录工具相同，可直接用作报告依据。 */
export const supplementEntriesSchema = z.array(z.object({
  门店: z.string(), 指标: z.string(), 数值: z.number(), 单位: z.string(), 来源: z.string(), 范围: z.string(),
  开始: z.iso.datetime({ offset: true }), 结束: z.iso.datetime({ offset: true }),
  期次: z.enum([
    /** 对比时段。 */
    "上期",
    /** 本轮统计时段。 */
    "本期",
  ]),
})).min(1);
type Measure = z.infer<typeof supplementEntriesSchema>[number];
/** 已实际补录的期次与受理时对应的时段，缺少某期时不推断该期数值。 */
type FilledPeriods = Partial<Record<Measure["期次"], ReturnType<typeof businessWindow>>>;

/** 两期数值仅在范围、来源和单位相同时配对。不完整的量不能贡献差额。 */
const comparison = z.object({
  门店: z.string(), 范围: z.string(), 指标: z.string(), 单位: z.string(), 来源: z.string(),
  上期: z.number().nullable(), 本期: z.number().nullable(), 变化: z.number().nullable(), 变化率百分数: z.number().nullable(),
});
/** 本轮补录的原值与计算值。旧回执仅有经营者填报，恢复原件时保持当时的摘要格式。 */
export const supplementDataSchema = z.object({
  经营者填报: supplementEntriesSchema, 同期变化: z.array(comparison).optional(),
});

/** 受理补录时一次配对计算，随后模型与报告直接读取同一回执。 */
export function supplementData(entries: Measure[]): { 经营者填报: Measure[]; 同期变化: z.infer<typeof comparison>[] } {
  const pairs = new Map<string, { item: Measure; 上期?: Measure; 本期?: Measure }>();
  for (const item of entries) {
    const key = JSON.stringify([item.门店, item.范围, item.指标, item.单位, item.来源]);
    const pair = pairs.get(key) ?? { item };
    if (pair[item.期次]) throw new ShopError(422, "同一期存在多笔相同口径的补录，请先核实。");
    pair[item.期次] = item;
    pairs.set(key, pair);
  }
  const 同期变化 = [];
  for (const { item, 上期, 本期 } of pairs.values()) {
    const { 门店, 范围, 指标, 单位, 来源 } = item;
    const previous = 上期?.数值 ?? null, current = 本期?.数值 ?? null;
    const { change, relativeChangePercent } = metricChanges(previous, current);
    同期变化.push({ 门店, 范围, 指标, 单位, 来源, 上期: previous, 本期: current, 变化: change, 变化率百分数: relativeChangePercent });
  }
  return { 经营者填报: entries, 同期变化 };
}

const stored = z.object({
  resultId: z.uuid(), summary: z.string(), data: supplementDataSchema,
});

/** 临时线程复用本轮结果编号。相同的范围、填报质量和统计窗口只提供一次，保留空缺与零的区别。 */
export function supplementPrompt(db: DatabaseSync, runId: string): {
  resultId: string; 范围: string; 来源: string; 保存状态: string;
  填报区间: FilledPeriods;
  填报: Pick<Measure, "期次" | "指标" | "数值" | "单位">[];
  同期变化: Pick<z.infer<typeof comparison>, "指标" | "变化" | "变化率百分数">[];
} | undefined {
  const row = db.prepare("SELECT receipt FROM b1_run_results WHERE run=? AND operation='supplement'").get(runId);
  if (!row) return;
  const { resultId, summary, data } = stored.parse(JSON.parse(String(row.receipt)));
  const [{ 范围, 来源 }] = data.经营者填报;
  const 填报区间: FilledPeriods = {};
  const 填报 = [];
  for (const { 期次, 指标, 数值, 单位, 开始, 结束 } of data.经营者填报) {
    填报区间[期次] ??= businessWindow({ start: 开始, end: 结束 });
    填报.push({ 期次, 指标, 数值, 单位 });
  }
  const 同期变化 = [];
  for (const { 指标, 变化, 变化率百分数 } of data.同期变化 ?? supplementData(data.经营者填报).同期变化) {
    同期变化.push({ 指标, 变化, 变化率百分数 });
  }
  return { resultId, 范围, 来源, 保存状态: summary, 填报区间, 填报, 同期变化 };
}

/** 本轮请求编号防重放。同一口径只更新明确填写的那一期，发生单位冲突时整个受理事务回滚。 */
export function merchantSupplement(
  db: DatabaseSync, shop: string, period: B1Period, asOf: string, detail: Supplement,
): Measure[] {
  const windows = diagnosisWindows(period, new Date(asOf));
  const key = [windows.previous.start, windows.previous.end, windows.current.start, windows.current.end].join("/");
  const quality = detail.estimated ? "商家估算" : "按记录填报";
  if (detail.saveToShop) db.exec(`CREATE TABLE IF NOT EXISTS b1_chat_measures (
    shop TEXT NOT NULL REFERENCES shops(id), window TEXT NOT NULL, scope TEXT NOT NULL, label TEXT NOT NULL,
    period TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, amount REAL NOT NULL, unit TEXT NOT NULL,
    quality TEXT NOT NULL, PRIMARY KEY(shop,window,scope,label,period))`);
  const write = detail.saveToShop ? db.prepare(`INSERT INTO b1_chat_measures VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(shop,window,scope,label,period) DO UPDATE SET amount=excluded.amount,quality=excluded.quality`) : null;
  const prior = detail.saveToShop ? db.prepare(`SELECT 1 FROM b1_chat_measures
    WHERE shop=? AND window=? AND scope=? AND label=? AND unit<>?`) : null;
  const entries: Measure[] = [];
  for (const row of detail.metrics) {
    const [label, unit] = supplementDefinition(row);
    if (prior?.get(shop, key, detail.scope, label, unit)) {
      throw new ShopError(422, "同一周期的同名指标需要采用相同单位，请检查指标及单位。");
    }
    for (const side of ["previous", "current"] as const) {
      const amount = row[side];
      if (amount === undefined) continue;
      const { start, end } = windows[side];
      if (start >= end) throw new ShopError(422, "该期尚无可填报的时间范围。");
      write?.run(shop, key, detail.scope, label, side, start, end, amount, unit, quality);
      entries.push({
        期次: side === "current" ? "本期" : "上期", 门店: "本店", 范围: detail.scope, 指标: label, 数值: amount,
        单位: unit, 来源: quality, ...businessWindow(windows[side]),
      });
    }
  }
  return entries;
}
