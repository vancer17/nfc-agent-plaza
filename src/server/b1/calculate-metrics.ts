/** B1 少量数值运算。只接受已给定的数值和单位，不查询资料，不产生可归档的经营依据。 */
import { z } from "zod";
import { decimalParts, metricChanges } from "./dataset-schema";

/** 与经营补录采用相同数量级，缺数显式传 null。 */
const scalar = z.number().min(-1e14).max(1e14).nullable();
/** 分母缺失与零分母均不能推算单价。 */
const fraction = z.strictObject({ numerator: scalar, denominator: scalar });

/** MCP 顶层为对象，按运算选择唯一一组操作数，禁止自由表达式或混用两期口径。 */
export const calculationSchema = z.strictObject({
  unit: z.string().trim().min(1).max(24).describe("结果单位，例如元、元/单。百分数输入用 %，如 12% 填 12。"),
  calculation: z.discriminatedUnion("operation", [
    /** 少量同单位数值相加。 */
    z.strictObject({ operation: z.literal("sum"), values: z.array(scalar).min(1).max(100) }),
    /** 本期减上期。 */
    z.strictObject({ operation: z.literal("difference"), previous: scalar, current: scalar }),
    /** 普通除法。 */
    fraction.extend({ operation: z.literal("divide") }),
    /** 两期已知数量或百分数比较。 */
    z.strictObject({ operation: z.literal("compare"), previous: scalar, current: scalar }),
    /** 按两组原值先分别相除，再对照两个商。 */
    z.strictObject({ operation: z.literal("compareRatios"), previous: fraction, current: fraction }),
  ]),
});

/** 对齐十进制位后只在输出时转回数字，0.1 元多次累计仍精确到分。 */
function sum(values: (number | null)[], limitations: string[]): number | null {
  const parts = [];
  let exponent = 0;
  for (const value of values) {
    if (value === null) {
      limitations.push("加数缺失，不能计算合计。");
      return null;
    }
    const part = decimalParts(value);
    exponent = Math.min(exponent, part.exponent);
    parts.push(part);
  }
  let total = BigInt(0);
  for (const part of parts) total += BigInt(part.digits + "0".repeat(part.exponent - exponent));
  return Number(String(total) + "e" + exponent);
}

/** 保留真实零分子。声明百分数时输出百分数，否则按所给单位直接计算商。 */
function divide(input: z.infer<typeof fraction>, percent: boolean, limitations: string[], period = ""): number | null {
  const { numerator, denominator } = input;
  if (denominator === null || denominator === 0 || numerator === null) {
    limitations.push(period + (denominator === null ? "分母缺失。" : denominator === 0 ? "分母为零。" : "分子缺失。"));
    return null;
  }
  const value = numerator / denominator * (percent ? 100 : 1);
  if (Number.isFinite(value)) return Number(value.toPrecision(15));
  limitations.push(period + "商超出可计算范围。");
  return null;
}

/** 只返回输入上的计算与限制，基数非正不返回涨跌幅，百分数差额另标百分点。 */
export function calculateMetrics({ unit, calculation: c }: z.infer<typeof calculationSchema>): string {
  const limitations: string[] = [];
  const percent = unit === "%" || unit === "％";
  const changeUnit = percent ? "百分点" : unit;
  const receipt = { unit, limitations, scope: "仅按所给数值运算，未核实来源与可比性。" };
  if (c.operation === "sum") return JSON.stringify({ ...receipt, value: sum(c.values, limitations) });
  if (c.operation === "divide") return JSON.stringify({ ...receipt, value: divide(c, percent, limitations) });
  const previous = c.operation === "compareRatios" ? divide(c.previous, percent, limitations, "上期") : c.previous;
  const current = c.operation === "compareRatios" ? divide(c.current, percent, limitations, "本期") : c.current;
  const { change, relativeChangePercent } = metricChanges(previous, current);
  if (change === null && !limitations.length) limitations.push("缺少完整的两期数值。");
  if (c.operation === "difference") return JSON.stringify({ ...receipt, unit: changeUnit, value: change });
  if (change !== null && relativeChangePercent === null) {
    limitations.push(previous === 0 ? "基数为零，无法计算变化率。" : "基数为负或变化率超出范围，未计算变化率。");
  }
  return JSON.stringify({ ...receipt, previous, current, change, changeUnit, relativeChangePercent });
}
