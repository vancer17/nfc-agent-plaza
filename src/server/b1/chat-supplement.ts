/** B1 补录在受理事务中生成本轮依据。仅明确勾选的数值进入经营资料，模型无权替商户写入。 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { businessWindow, diagnosisWindows, type B1Period } from "@/domain/b1/evidence";
import { supplementDefinition, type Supplement } from "@/domain/b1/supplement";
import { ShopError } from "@/server/shops/http";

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

const stored = z.object({
  resultId: z.uuid(), summary: z.string(), data: z.object({ 经营者填报: supplementEntriesSchema }),
});

/** 临时线程复用本轮结果编号。相同的范围、填报质量和统计窗口只提供一次，保留空缺与零的区别。 */
export function supplementPrompt(db: DatabaseSync, runId: string): {
  resultId: string; 范围: string; 来源: string; 保存状态: string;
  填报区间: FilledPeriods;
  填报: Pick<Measure, "期次" | "指标" | "数值" | "单位">[];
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
  return { resultId, 范围, 来源, 保存状态: summary, 填报区间, 填报 };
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
