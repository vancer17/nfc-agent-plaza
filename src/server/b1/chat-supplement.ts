/** 当前会话的经营补充资料，可按经营者选择归档到本店的精确对照期。 */
import { z } from "zod";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { diagnosisWindows, type B1Period } from "@/domain/b1/evidence";

const metrics = {
  revenue: ["成交额", "元"], orders: ["已支付订单", "单"], visitors: ["实际进店人数", "人"],
  tables: ["到店桌数", "桌"], grossProfit: ["毛利额", "元"],
} as const;
const numeric = z.number().finite().min(-1e14).max(1e14);
const knownMeasurement = z.object({
  metric: z.enum(["revenue","orders","visitors","tables","grossProfit"]),
  previous: numeric.optional(), current: numeric.optional(),
}).strict().refine(row => row.previous !== undefined || row.current !== undefined, "至少填写一期数值。")
  .refine(row => [row.previous,row.current].every(value => value === undefined ||
    ((row.metric === "grossProfit" || value >= 0) &&
    (!["orders","visitors","tables"].includes(row.metric) || Number.isSafeInteger(value)))), "请检查单位和数值。");

/** 商家可以按自己的经营口径提供数值；历史字段仍按原单位校验。 */
const customMeasurement = z.object({
  label:z.string().trim().min(1).max(100), unit:z.string().trim().min(1).max(24),
  previous:numeric.optional(), current:numeric.optional(),
}).strict().refine(row=>row.previous!==undefined || row.current!==undefined, "至少填写一期数值。");
const measurement = z.union([knownMeasurement,customMeasurement]);
function definition(row:z.infer<typeof measurement>):readonly [string,string] {
  return "metric" in row ? metrics[row.metric] : [row.label,row.unit];
}

export const supplementSchema = z.object({
  scope: z.string().trim().min(1).max(120), estimated: z.boolean(), saveToShop: z.boolean(),
  metrics: z.array(measurement).min(1).max(40),
}).strict().refine(value => new Set(value.metrics.map(m => definition(m)[0])).size === value.metrics.length, "同一指标仅能填写一次。");

export function merchantSupplement(shop: string, period: B1Period, asOf: string, detail: z.infer<typeof supplementSchema>) {
  const windows = diagnosisWindows(period, new Date(asOf));
  const key = [windows.previous.start, windows.previous.end, windows.current.start, windows.current.end].join("/");
  const quality = detail.estimated ? "商家估算" : "按记录填报";
  const entries = detail.metrics.flatMap(row => (["previous","current"] as const).flatMap(side => {
    const amount = row[side];
    return amount === undefined ? [] : [{
      side, label:definition(row)[0], unit:definition(row)[1], amount,
      start:windows[side].start, end:windows[side].end,
    }];
  }));
  if (detail.saveToShop) {
    withShopDb(db => {
      db.exec(`CREATE TABLE IF NOT EXISTS b1_chat_measures (
        shop TEXT NOT NULL REFERENCES shops(id), window TEXT NOT NULL, scope TEXT NOT NULL, label TEXT NOT NULL,
        period TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, amount REAL NOT NULL, unit TEXT NOT NULL,
        quality TEXT NOT NULL, PRIMARY KEY(shop,window,scope,label,period))`);
      db.exec("BEGIN IMMEDIATE");
      try {
        const write = db.prepare(`INSERT INTO b1_chat_measures VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(shop,window,scope,label,period) DO UPDATE SET amount=excluded.amount,quality=excluded.quality`);
        const prior=db.prepare("SELECT DISTINCT unit FROM b1_chat_measures WHERE shop=? AND window=? AND scope=? AND label=?");
        for (const entry of entries) {
          if(prior.all(shop,key,detail.scope,entry.label).some(row=>row.unit!==entry.unit))
            throw new ShopError(422,"同一周期的同名指标需要采用相同单位，请检查指标及单位。");
          write.run(shop,key,detail.scope,entry.label,entry.side,entry.start,entry.end,entry.amount,entry.unit,quality);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    });
  }
  return [
    detail.saveToShop ? "经营者已保存下列经营资料，已更新 merchant_measures，请重新读取相应期间及范围。" : "经营者本次提供以下资料，仅用于本会话。",
    JSON.stringify({范围:detail.scope,来源:quality,窗口:windows,指标:entries.map(e => ({
      周期:e.side === "current" ? "本期" : "上期",指标:e.label,数值:e.amount,单位:e.unit,
    }))}), "仅使用已填数值；空缺仍是未知。"
  ].join("\n");
}
