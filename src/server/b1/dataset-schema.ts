/**
 * B1 聊天表格的工具契约和单页缓存格式。Web 与本地计算进程共享定义，
 * 输入只允许本轮数据集与编号字段，不接收用户提供的表达式或路径。
 */
import { z } from "zod";
import type { SheetCell } from "../../domain/b1/workbook.ts";

/** 聊天表格资源上限。超限拒绝对应页，不将截断表当作完整数据。 */
export const datasetLimits = {
  /** 工作簿最多可枚举的工作表。 */
  sheets: 32,
  /** 单表有效列上限。 */
  columns: 64,
  /** 单表数据行，不含表头。 */
  rows: 20000,
  /** 单个文件的总矩形单元格数，含空值。 */
  cells: 300000,
  /** 预留回执空间给来源、引用编号等工作台字段。 */
  resultBytes: 24 * 1024,
} as const;

/** 统计执行和同轮缓存键共用的缺省口径。 */
export const datasetDefaults = {
  /** 不分组时只给总计。 */
  groupBy: [],
  /** 分组查询默认同时给出全量总计。 */
  includeTotals: true,
  /** 默认展示前二十个分组。 */
  limit: 20,
} as const;

/** 表格处理子进程实际接受的统计操作。 */
const datasetKind = z.enum([
  /** 页内字段目录和限量样本。 */
  "describe_dataset",
  /** 单期或全表汇总。 */
  "aggregate_dataset",
  /** 两个不重叠时段的变化。 */
  "compare_periods",
]);
/** 表格查询入口与本地执行器共享的操作名称。 */
export type DatasetKind = z.infer<typeof datasetKind>;

const window = z.object({ start: z.string(), end: z.string(), label: z.string() });
/** Web 写入、子进程核对的内部任务，仅支持固定格式和工具。 */
export const datasetJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("parse"), preview: z.boolean().optional(), format: z.enum([
    /** 带编码识别的文本表格。 */
    "csv",
    /** Excel 多页工作簿。 */
    "xlsx",
  ]) }),
  z.strictObject({
    kind: datasetKind, input: z.unknown(),
    windows: z.strictObject({ current: window, previous: window }),
  }),
]);
/** 本地进程间任务数据，不接受任何凭据和外部路径。 */
export type DatasetJob = z.infer<typeof datasetJobSchema>;

/** 可修正的资料错误。仅允许经过业务转换的错误在进程间传递。 */
export class DatasetError extends Error {
  readonly status: 413 | 422;
  /** 标注格式错误或资源超限，不带入原始异常和文件内容。 */
  constructor(message: string, status: 413 | 422 = 422) {
    super(message);
    this.status = status;
  }
}

const field = z.string().regex(/^c[1-9]\d?$/).describe("使用 describe_dataset 返回的列编号，例如 c2。");
const range = z.strictObject({
  start: z.iso.datetime({ offset: true }).describe("含起点，ISO 时间需带时区。"),
  end: z.iso.datetime({ offset: true }).describe("不含终点，ISO 时间需带时区。"),
});
const metricFields = z.strictObject({
  kind: z.enum([
    /** 统计行数，指定去重键时统计唯一记录数。 */
    "count",
    /** 指定数值列求和。 */
    "sum",
    /** 指定数值列算术平均。 */
    "average",
    /** 分子、分母分别汇总后计算百分比。 */
    "ratioOfSums",
    /** 按已明确的状态和去重键计算命中记录百分比。 */
    "ratioOfCounts",
  ]).describe("count 计数，sum、average 需 field。ratioOfSums 需 numerator 和 denominator。ratioOfCounts 需 field、match 和顶层 deduplicateBy。"),
  field: field.optional().describe("求和、均值的数值列或命中率的状态列编号。"),
  numerator: field.optional().describe("分子数值列编号。"),
  denominator: field.optional().describe("分母数值列编号。"),
  match: z.string().trim().min(1).max(128).optional().describe("显式声明命中的状态原值，精确匹配。"),
});
const metric = metricFields.refine(
  /** 根据指标选项校验字段组合，禁止省略必要口径或带入会被忽略的字段。 */
  (m: z.infer<typeof metricFields>): boolean => {
    const ratio = m.kind === "ratioOfSums";
    return !!m.field === (m.kind !== "count" && !ratio) && !!m.numerator === ratio &&
      !!m.denominator === ratio && !!m.match === (m.kind === "ratioOfCounts");
  },
  "请按指标类型指定所需列和状态。",
);

/** 一个数据集引用只对应一页。 */
const dataset = z.strictObject({
  datasetId: z.uuid().describe("本轮打开工作表时返回的数据集编号。"),
});

/** 默认只描述字段，只有指定的少量列可以回传短样本。 */
export const describeDatasetSchema = dataset.extend({
  sampleFields: z.array(field).min(1).max(3).optional().describe("需核对原始取值时指定最多三列，仅返回前三行短样本。"),
});

const aggregationFields = dataset.extend({
  metric,
  groupBy: z.array(field).max(2).optional().describe("按一到两个列编号分组，省略时只给总计。"),
  includeTotals: z.boolean().optional().describe("分组时是否同时计算全表总计，默认是。"),
  deduplicateBy: field.optional().describe("每期唯一记录键。同键口径冲突会拒绝，按状态算比例时必填。"),
  limit: z.int().min(1).max(30).optional().describe("按原表出现顺序最多展示的分组数。"),
});
const aggregation = aggregationFields.refine(
  /** 计数率必须有指定的去重键，分组字段不能重复。 */
  (input: z.infer<typeof aggregationFields>): boolean => (input.metric.kind !== "ratioOfCounts" || !!input.deduplicateBy) &&
    new Set(input.groupBy).size === (input.groupBy?.length ?? 0),
  "按状态计比率须提供 deduplicateBy，分组列不得重复。",
);

/** 单表汇总默认覆盖整页，也可指定一个带时区的时间窗。 */
export const aggregateDatasetSchema = aggregation.safeExtend({
  periodField: field.optional().describe("用于筛选时段的日期列编号，与 window 同时提供。"),
  window: range.optional(),
}).refine(
  /** 确认筛选起止时间和日期列同时提供。 */
  (input: { periodField?: string; window?: z.infer<typeof range> }): boolean => !!input.periodField === !!input.window,
  "请同时指定日期列和筛选窗口。",
);

/** 比较默认采用会话统计窗口。自定义比较须显式传入前后两期。 */
export const comparePeriodsSchema = aggregation.safeExtend({
  periodField: field.describe("日期或时间列编号，按北京时间左闭右开划分两期。"),
  previous: range.optional().describe("对比期。与 current 同时指定，省略时采用会话窗口。"),
  current: range.optional().describe("本期，两期须等长、先后有序且不重叠。"),
}).refine(
  /** 拒绝只覆盖会话某一期的自定义参数。 */
  (input: { previous?: z.infer<typeof range>; current?: z.infer<typeof range> }): boolean => !!input.previous === !!input.current,
  "请同时指定本期和对比期。",
);

/** 子进程只返回有明确口径的结果，来源关系由拥有授权的业务仓储补充。 */
export const datasetResultSchema = z.strictObject({
  status: z.enum([
    /** 可按给定范围完整复算。 */
    "ready",
    /** 有可用结果，存在缺失、粒度限制或明细截断。 */
    "partial",
    /** 缺期或分母为零，无法给出所求结果。 */
    "unavailable",
  ]), summary: z.string(), metric: z.string().optional(), details: z.array(z.string().max(240)).max(8).optional(),
  data: z.record(z.string(), z.unknown()), coverage: z.record(z.string(), z.unknown()),
  limitations: z.array(z.string()), truncated: z.boolean(),
});
/** 未附上工作台结果编号的本地统计回执。 */
export type DatasetResult = z.infer<typeof datasetResultSchema>;

/** 合计与分组共用的单期原始量。缺行时仅保留能核实的小计，禁止将其用作完整指标。 */
export const metricValueSchema = z.object({
  rows: z.int().nonnegative(), value: z.number().nullable(), missing: z.int().positive().optional(),
  knownSubtotal: z.number().optional(), numerator: z.number().nullable().optional(), denominator: z.number().nonnegative().nullable().optional(),
  knownNumerator: z.number().optional(), knownDenominator: z.number().nonnegative().optional(),
});

/** 报告读取同轮原始比较值。早期存档没有相对变化率，按原列恢复。 */
export const metricComparisonSchema = z.object({
  previous: metricValueSchema.nullable(), current: metricValueSchema.nullable(), change: z.number().nullable(),
  relativeChangePercent: z.number().nullable().optional(),
  numeratorChange: z.number().nullable().optional(), denominatorChange: z.number().nullable().optional(),
});

/** 以十进制有效数字和指数表示有限数值；对齐小数位后计算差额，避免金额相减产生浮点尾差。 */
export function decimalParts(value: number): { digits: string; exponent: number } {
  const [mantissa, power = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { digits: whole + fraction, exponent: Number(power) - fraction.length };
}

/** 比较同口径的两期数值。相对变化率单位为百分数，基数非正时只返回差额，缺期不补零。 */
export function metricChanges(previous: number | null, current: number | null): {
  change: number | null; relativeChangePercent: number | null;
} {
  if (previous === null || current === null || !Number.isFinite(previous) || !Number.isFinite(current)) {
    return { change: null, relativeChangePercent: null };
  }
  const before = decimalParts(previous), after = decimalParts(current);
  const exponent = Math.min(before.exponent, after.exponent);
  const difference = BigInt(after.digits + "0".repeat(after.exponent - exponent)) -
    BigInt(before.digits + "0".repeat(before.exponent - exponent));
  const change = Number(String(difference) + "e" + exponent);
  const percent = previous > 0 ? change / previous * 100 : null;
  return {
    change: Number.isFinite(change) ? change : null,
    relativeChangePercent: percent !== null && Number.isFinite(percent) ? Number(percent.toPrecision(15)) : null,
  };
}

const cells = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(datasetLimits.columns);

/** 表头和数据行以独立 JSON 行编码。只解码当前一行，便于评论读取方按批让出执行权。 */
export function* datasetLines(payload: Buffer): Generator<SheetCell[]> {
  let start = 0;
  while (start < payload.length) {
    const end = payload.indexOf(10, start);
    if (end < 0) throw new DatasetError("工作表缓存不完整。");
    const row: unknown = JSON.parse(payload.toString("utf8", start, end));
    yield cells.parse(row);
    start = end + 1;
  }
}
