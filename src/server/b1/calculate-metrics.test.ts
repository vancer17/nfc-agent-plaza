/** B1 小型计算器只接受声明单位的结构化操作数，比较与源工具共用变化率定义。 */
import { expect, it } from "vitest";
import { calculationSchema, calculateMetrics } from "./calculate-metrics";

/** 复现 MCP 的参数校验并读取实际文本回执。 */
function compute(unit: string, calculation: unknown): unknown {
  return JSON.parse(calculateMetrics(calculationSchema.parse({ unit, calculation })));
}

it("每单成交额以两期各自订单作分母，百分数差额标为百分点",
  /** 核对商、绝对变化和相对变化三个不同的量。 */
  (): void => {
    const calculation = { operation: "compareRatios", previous: { numerator: 12000, denominator: 100 },
      current: { numerator: 11700, denominator: 90 } };
    expect(compute("元/单", calculation)).toMatchObject({
      previous: 120, current: 130, change: 10, changeUnit: "元/单", relativeChangePercent: expect.closeTo(8.3333, 4),
    });
    expect(compute("%", { ...calculation, previous: { numerator: 1, denominator: 5 }, current: { numerator: 3, denominator: 10 } }))
      .toMatchObject({ previous: 20, current: 30, change: 10, changeUnit: "百分点", relativeChangePercent: 50 });
  },
);

it("零和缺数不会互相替代，基期为零仍可给出差额",
  /** 未知分母只影响对应期，另一期间真实的零保留。 */
  (): void => {
    expect(compute("元", { operation: "compare", previous: 0, current: 30 }))
      .toMatchObject({ change: 30, relativeChangePercent: null, limitations: [expect.stringContaining("基数为零")] });
    for (const denominator of [null, 0]) {
      expect(compute("元/单", { operation: "compareRatios", previous: { numerator: 1, denominator },
        current: { numerator: 0, denominator: 90 } })).toMatchObject({
        previous: null, current: 0, change: null, relativeChangePercent: null, limitations: [expect.stringContaining("分母")],
      });
    }
    expect(compute("元", { operation: "sum", values: [2, null] })).toMatchObject({ value: null });
  },
);

it("小额累加和差额不带尾差，拒绝额外代码和大数组",
  /** 验证输入边界，不执行模型提供的表达式。 */
  (): void => {
    expect(compute("元", { operation: "sum", values: Array(100).fill(0.1) })).toMatchObject({ value: 10 });
    expect(compute("元", { operation: "difference", previous: 0.3, current: 0.1 })).toMatchObject({ value: -0.2 });
    for (const calculation of [{ operation: "sum", values: Array(101).fill(1) },
      { operation: "divide", numerator: 1, denominator: 2, code: "1+1" }, { operation: "sql", query: "SELECT 1" }]) {
      expect(calculationSchema.safeParse({ unit: "元", calculation }).success).toBe(false);
    }
  },
);
