/** B1 在独立的内存 DuckDB 中分析本次经营资料；实例不会跨门店复用。 */
import "server-only";
import { AVA } from "@antv/ava";
import { ShopError } from "@/server/shops/http";

/** 两个时期使用相同单位的经营指标，无法计算的值以空值返回。 */
export interface ComparisonRow { label: string; unit: string; previous: number | null; current: number | null }

const staffing = [
  { field: "orders", label: "完成订单", unit: "单" },
  { field: "hours", label: "实际投入工时", unit: "小时" },
  { field: "workload", label: "每工时完成订单", unit: "单/工时" },
];
const cash = [
  { field: "receipts", label: "销售收款（退款前）", unit: "元" },
  { field: "refunds", label: "实际退款", unit: "元" },
  { field: "other", label: "其他流入", unit: "元" },
  { field: "payments", label: "其他付款（不含退款）", unit: "元" },
  { field: "balance", label: "所填项目收付差额", unit: "元" },
];

/** 同一口径下比较两期，零工时的负荷保留为空，现金按分计算。 */
export async function analyzeB1Rows(kind: "staffing" | "cash", previous: number[], current: number[]): Promise<ComparisonRow[]> {
  const staff = kind === "staffing";
  const columns = staff ? staffing : cash;
  const inputs = columns.slice(0, -1);
  const rows = [previous, current].map((values, i) => {
    if (values.length !== inputs.length || values.some(v => !Number.isFinite(v) || v < 0)) {
      throw new ShopError(422, "请补全两个周期的非负数值。");
    }
    return { period: i, ...Object.fromEntries(inputs.map(({field}, index) => [field, values[index]])) };
  });
  const calculation = staff ? "ROUND(orders / NULLIF(hours, 0), 2) AS workload"
    : "CAST(receipts AS DECIMAL(18,2)) - CAST(refunds AS DECIMAL(18,2)) + CAST(other AS DECIMAL(18,2)) - CAST(payments AS DECIMAL(18,2)) AS balance";
  // AVA 构造契约要求模型名。仅执行固定的本地查询，不装配外部模型凭证。
  const ava = new AVA({
    llm: { model: "offline", maxRetries: 0 },
    engine: { type: "duckdb", options: { queryTimeoutMs: 3500, memoryLimit: "128MB", threads: 1, maxTempDirectorySize: "64MB" } },
  });
  try {
    await ava.source({ type: "json", options: { data: rows } });
    const result = await ava.query("SELECT *, " + calculation + " FROM data ORDER BY period");
    return columns.map(({field, label, unit}) => {
      const [before, after] = result.data.map(row => row[field] == null ? null : Number(row[field]));
      return {label, unit, previous: before, current: after};
    });
  } finally {
    await ava.dispose();
  }
}
