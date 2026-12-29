/** 经营补录只接受商户本轮明确填写的数值，缺失与真实零值分别保存。 */
import { z } from "zod";

/** 预设口径的名称与单位同时用于填报、校验和经营资料。 */
export const supplementMetrics = {
  /** 成交金额。 */
  revenue: ["成交额", "元"],
  /** 已支付的订单数。 */
  orders: ["已支付订单", "单"],
  /** 线下进店人数。 */
  visitors: ["实际进店人数", "人"],
  /** 线下用餐桌数。 */
  tables: ["到店桌数", "桌"],
  /** 允许为负的毛利额。 */
  grossProfit: ["毛利额", "元"],
} as const;
const numeric = z.number().finite().min(-1e14).max(1e14);
const periods = { previous: numeric.optional(), current: numeric.optional() };
const measurement = z.union([
  z.strictObject({ metric: z.enum(["revenue", "orders", "visitors", "tables", "grossProfit"]), ...periods }),
  z.strictObject({ label: z.string().trim().min(1).max(100), unit: z.string().trim().min(1).max(24), ...periods }),
]);

/** 将预设口径和自定义指标转换成同一对单位、名称字段。 */
export function supplementDefinition(row: z.infer<typeof measurement>): readonly [string, string] {
  return "metric" in row ? supplementMetrics[row.metric] : [row.label, row.unit];
}

const fields = z.strictObject({
  scope: z.string().trim().min(1).max(120), estimated: z.boolean(), saveToShop: z.boolean(),
  metrics: z.array(measurement).min(1).max(40),
});
/** 只在受理本轮时提交，是否存入门店由经营者选择。 */
export type Supplement = z.infer<typeof fields>;
/** 防止用自定义同名项绕过计数或金额约束。 */
export const supplementSchema = fields.refine(
  /** 同一口径只能提交一次，计数必须为非负整数。 */
  (input: Supplement): boolean => {
    const seen = new Set<string>();
    for (const row of input.metrics) {
      const [label] = supplementDefinition(row);
      if (seen.has(label) || (row.previous === undefined && row.current === undefined)) return false;
      seen.add(label);
      if ("label" in row) {
        for (const [name] of Object.values(supplementMetrics)) if (name === label) return false;
        continue;
      }
      for (const value of [row.previous, row.current]) {
        if (value === undefined || row.metric === "grossProfit") continue;
        if (value < 0 || (row.metric !== "revenue" && !Number.isSafeInteger(value))) return false;
      }
    }
    return true;
  }, "请检查补录指标、单位和数值，同一指标只填写一次。",
);
