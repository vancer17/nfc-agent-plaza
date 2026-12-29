/**
 * B1 表格本地计算。只把归一后的期别、分组序号和数值交给 AVA 的固定 DuckDB 查询。
 * 原始表头、维度值、状态文本和外部输入均不参与 SQL 生成。
 */
import { z } from "zod";
import { beijingOffsetMs, businessTimestamp, formatDiagnosisWindow, type B1Window } from "../../domain/b1/evidence.ts";
import type { SheetCell } from "../../domain/b1/workbook.ts";
import {
  aggregateDatasetSchema, comparePeriodsSchema, describeDatasetSchema, datasetDefaults, DatasetError, datasetLimits, datasetLines,
  type DatasetKind, type DatasetResult,
} from "./dataset-schema.ts";

/** 比较与汇总共用同一套指标、分组和去重规则。 */
type Query = z.infer<typeof aggregateDatasetSchema> | z.infer<typeof comparePeriodsSchema>;
/** 经过数据粒度裁剪的 UTC 毫秒窗口。 */
interface WindowBounds { start: number; end: number }
/** 只含数值且列名固定的本地查询输入。 */
type Observation = { period: number; segment: number; n: number; d: number };
/** 单期统计值，百分比保留可以复算的原始分子分母。 */
interface MetricValue { rows: number; value: number | null; numerator?: number; denominator?: number }
/** 两期各自缺测时对应值保留为空。 */
interface PeriodValues { current: MetricValue | null; previous: MetricValue | null }

const dayMs = 86400_000;
const date = z.iso.date(), timestamp = z.iso.datetime({ offset: true });

/** 只转换能安全表达的普通十进制数，不对带前导零的编号、超长数字或单位文本做隐式换算。 */
function numeric(cell: SheetCell): number | null {
  if (typeof cell === "number") return cell;
  if (typeof cell !== "string" || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cell) || cell.replace(/\D/g, "").length > 15) return null;
  return Number(cell);
}

/** 识别显式日历日期和时间。无时区的电子表格日期按北京时间解释，拒绝无效日期自动进位。 */
function instant(cell: SheetCell): { ms: number; dayOnly: boolean } | null {
  if (typeof cell !== "string") return null;
  const parts = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d\d:\d\d)?)?$/.exec(cell);
  if (!parts) return null;
  const day = parts[1] + "-" + parts[2].padStart(2, "0") + "-" + parts[3].padStart(2, "0");
  if (!date.safeParse(day).success) return null;
  if (!parts[4]) return { ms: Date.parse(day) - beijingOffsetMs, dayOnly: true };
  const clock = parts[4].length === 5 ? parts[4] + ":00" : parts[4];
  const iso = day + "T" + clock + (parts[5] ?? "+08:00");
  if (!timestamp.safeParse(iso).success || !Number.isFinite(Date.parse(iso))) return null;
  return { ms: Date.parse(iso), dayOnly: false };
}

/** 描述与统计均只允许来自当前页目录的列编号，显示名不参与索引或生成 SQL。 */
function columnIndex(headers: string[], field: string): number {
  const i = Number(field.slice(1)) - 1;
  if (!Number.isInteger(i) || i < 0 || i >= headers.length) throw new DatasetError("工作表没有 " + field + " 列，请先查看字段目录。");
  return i;
}

/** 类型和缺失率检查覆盖全页。只有明确指定样本列才附上相应的单元格。 */
function describe(headers: string[], rows: SheetCell[][], sampleFields: string[] = []): DatasetResult {
  const columns = [];
  for (const [index, name] of headers.entries()) {
    const types = new Set<string>();
    let missing = 0;
    for (const row of rows) {
      const cell = row[index];
      if (cell === null) { missing++; continue; }
      const time = instant(cell);
      types.add(time ? time.dayOnly ? "date" : "datetime" : numeric(cell) !== null ? "number" : typeof cell);
    }
    const type = !types.size ? "empty" : types.size === 1 ? [...types][0] : "mixed";
    columns.push({ id: "c" + (index + 1), name, type, missing });
  }
  const indices = [];
  for (const field of new Set(sampleFields)) indices.push(columnIndex(headers, field));
  const sample = [];
  let shortened = false;
  for (const row of indices.length ? rows.slice(0, 3) : []) {
    const values: Record<string, SheetCell> = {};
    for (const i of indices) {
      const cell = row[i];
      if (typeof cell === "string" && cell.length > 32) {
        shortened = true;
        values[columns[i].id] = cell.slice(0, 32) + "…";
      } else values[columns[i].id] = cell;
    }
    sample.push(values);
  }
  const data = indices.length ? { columns, sample } : { columns };
  const result: DatasetResult = { status: "ready", summary: "工作表有 " + rows.length + " 行数据、" + columns.length + " 列。",
    data, coverage: { rows: rows.length, columns: columns.length },
    limitations: indices.length ? ["样本仅展示指定列前几行的短值，类型和缺失数按整页统计。"] : [],
    truncated: shortened || (indices.length > 0 && sample.length < rows.length) };
  while (Buffer.byteLength(JSON.stringify(result)) > datasetLimits.resultBytes) {
    if (!sample.length) throw new DatasetError("字段目录过长，请缩短列名。", 413);
    sample.pop();
    result.truncated = true;
  }
  return result;
}

/** 核对日期列及两期选择。日粒度只纳入完整自然日，禁止把部分日期折算成小时数据。 */
function windowsFor(
  query: Query, times: ({ ms: number; dayOnly: boolean } | null)[], defaults: { previous: B1Window; current: B1Window },
  compare: boolean,
): { current: WindowBounds; previous?: WindowBounds; clipped: boolean; dayOnly: boolean } | undefined {
  if (!query.periodField) return;
  const dayOnly = times.some(
    /** 任何一行只有日期时，统一到最粗可用粒度。 */
    (value: { dayOnly: boolean } | null): boolean => !!value?.dayOnly,
  );
  let clipped = false;
  /** 将时区明确的窗口转换为顺序有效的时间戳区间。 */
  function bounds(range: Pick<B1Window, "start" | "end">): WindowBounds {
    const start = Date.parse(range.start), end = Date.parse(range.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new DatasetError("时间窗口必须指定有效的起止时刻。");
    return { start, end };
  }
  /** 将日粒度窗口向内裁剪到北京时间零点，空区间保留为空。 */
  function align(range: WindowBounds): WindowBounds {
    if (!dayOnly) return range;
    const start = Math.ceil((range.start + beijingOffsetMs) / dayMs) * dayMs - beijingOffsetMs;
    const end = Math.floor((range.end + beijingOffsetMs) / dayMs) * dayMs - beijingOffsetMs;
    clipped ||= start !== range.start || end !== range.end;
    return { start, end: Math.max(start, end) };
  }
  const current = bounds(("window" in query && query.window) || ("current" in query && query.current) || defaults.current);
  const previous = compare ? bounds(("previous" in query && query.previous) || defaults.previous) : undefined;
  if (previous && (previous.end > current.start || previous.end - previous.start !== current.end - current.start)) {
    throw new DatasetError("请指定等长、前后有序且不重叠的两个窗口。");
  }
  const windows = { current: align(current), previous: previous && align(previous) };
  if (windows.previous && windows.current.end - windows.current.start !== windows.previous.end - windows.previous.start) {
    throw new DatasetError("按完整自然日截取后两期不等长，请指定相同天数的日期区间。");
  }
  return { ...windows, clipped, dayOnly };
}

/** 只用固定 SQL 汇总原始量。编号为负的分组仍计入总数，不出现在有上限的明细中。 */
async function grouped(rows: Observation[], kind: Query["metric"]["kind"]): Promise<Map<number, PeriodValues>> {
  const groups = new Map<number, PeriodValues>();
  if (!rows.length) return groups;
  const { AVA } = await import("@antv/ava");
  const ava = new AVA({
    // AVA 的构造契约要求模型名。仅使用本地 source/query，不装配提供方密钥或调用 analyze。
    llm: { model: "offline", maxRetries: 0 },
    engine: { type: "duckdb", options: { queryTimeoutMs: 3500, memoryLimit: "128MB", threads: 1, maxTempDirectorySize: "0MB" } },
  });
  const ratio = kind === "ratioOfSums" || kind === "ratioOfCounts";
  try {
    await ava.source({ type: "json", options: { data: rows } });
    const result = await ava.query(`SELECT period, segment, COUNT(*)::DOUBLE AS count_rows,
        SUM(n)::DOUBLE AS numerator, SUM(d)::DOUBLE AS denominator,
        SUM(n) / NULLIF(SUM(d), 0) AS quotient
      FROM data GROUP BY GROUPING SETS ((period, segment), (period))
      HAVING segment IS NULL OR segment >= 0 ORDER BY segment NULLS FIRST, period`,
    { maxRows: 64, maxResultBytes: datasetLimits.resultBytes });
    if (result.truncated) throw new DatasetError("分组结果超出上限，请减少分组。", 413);
    for (const row of result.data) {
      const id = row.segment === null ? -1 : Number(row.segment);
      const pair: PeriodValues = groups.get(id) ?? { current: null, previous: null };
      const n = Number(row.numerator), d = Number(row.denominator);
      if (!Number.isFinite(n) || !Number.isFinite(d) || Math.abs(n) > Number.MAX_SAFE_INTEGER || d > Number.MAX_SAFE_INTEGER) {
        throw new DatasetError("汇总数值超出安全精度，请缩小统计范围。");
      }
      const value = ratio || kind === "average" ? row.quotient === null ? null : Number(row.quotient) * (ratio ? 100 : 1) : n;
      pair[Number(row.period) ? "current" : "previous"] = { rows: Number(row.count_rows),
        value: value === null ? null : rounded(value), ...(ratio && { numerator: rounded(n), denominator: rounded(d) }) };
      groups.set(id, pair);
    }
    return groups;
  } finally {
    await ava.dispose();
  }
}

/** 保留十五位有效数字，消除二进制浮点计算在回执中的尾数噪声。 */
function rounded(value: number): number {
  if (!Number.isFinite(value)) throw new DatasetError("结果超出数值范围。");
  return Number.isSafeInteger(value) ? value : Number(value.toPrecision(15));
}

/** 比较原始数量及汇总后的比率，缺期或零分母只返回未知。 */
function comparison({ previous, current }: PeriodValues, ratio: boolean): PeriodValues & {
  change: number | null; numeratorChange?: number | null; denominatorChange?: number | null;
} {
  const change = current?.value == null || previous?.value == null ? null : rounded(current.value - previous.value);
  if (!ratio) return { previous, current, change };
  return { previous, current, change,
    numeratorChange: current?.numerator == null || previous?.numerator == null ? null : rounded(current.numerator - previous.numerator),
    denominatorChange: current?.denominator == null || previous?.denominator == null ? null : rounded(current.denominator - previous.denominator) };
}

/** 根据同一份计算结果生成可回看的原表口径。百分比附原始分子分母，单项直接保留表头中的单位。 */
function detail(label: string, values: ReturnType<typeof comparison>, compare: boolean, ratio: boolean, field: string): string {
  /** 仅在展示时压缩小数位，不将非零小量显示为零。 */
  function format(value: number): string {
    return Math.abs(value) < 0.0001 ? String(value) : String(Number(value.toFixed(4)));
  }
  /** 缺失与零分母均标注未知，零分母保留原数量。 */
  function item(value: MetricValue | null): string {
    if (!value) return "未知";
    const shown = value.value === null ? "未知" : format(value.value) + (ratio ? "%" : "");
    return ratio ? value.numerator + "/" + value.denominator + "（" + shown + "）" : shown;
  }
  const title = label.replace(/\s+/g, " ").slice(0, 40) + "　" + (field ? field.slice(0, 40) + " " : "");
  if (!compare) return title + item(values.current);
  const change = values.change === null ? "未知" : (values.change > 0 ? "+" : "") + format(values.change) + (ratio ? " 个百分点" : "");
  return title + item(values.previous) + "→ " + item(values.current) + "，变化 " + change;
}

/** 按已核实的列编号筛选完整记录并去重，在内存 DuckDB 中计算同口径总计和分组。 */
async function calculate(headers: string[], rows: SheetCell[][], query: Query, compare: boolean,
  defaults: { previous: B1Window; current: B1Window }): Promise<DatasetResult> {
  const { metric, groupBy, limit, includeTotals: wantTotals } = { ...datasetDefaults, ...query };
  const ratio = metric.kind === "ratioOfSums" || metric.kind === "ratioOfCounts";
  const index = columnIndex.bind(null, headers);
  const dimensions = groupBy.map(index);
  const key = query.deduplicateBy && index(query.deduplicateBy);
  const dateIndex = query.periodField && index(query.periodField);
  const a = metric.numerator ?? metric.field, b = metric.denominator;
  const first = a ? index(a) : null, second = b ? index(b) : null;
  const times = [];
  if (typeof dateIndex === "number") {
    for (const row of rows) {
      const cell = row[dateIndex], time = instant(cell);
      if (cell !== null && !time) throw new DatasetError("日期列存在无法识别的日期，请核对该列及时间格式。");
      times.push(time);
    }
  }
  const limitations: string[] = [];
  const windows = windowsFor(query, times, defaults, compare);
  if (windows?.clipped) limitations.push("资料包含日粒度记录，只能按北京时间完整自然日统计，无法核实未覆盖的小时。");
  const values: Observation[] = [], names: Record<string, SheetCell>[] = [];
  const ids = new Map<string, number>(), seen = new Map<string, string>();
  let duplicates = 0, missing = 0, outside = 0;
  for (const [i, row] of rows.entries()) {
    let period = 1;
    if (windows) {
      const ms = times[i]?.ms;
      if (ms === undefined) { missing++; continue; }
      if (windows.previous && ms >= windows.previous.start && ms < windows.previous.end) period = 0;
      else if (ms < windows.current.start || ms >= windows.current.end) { outside++; continue; }
    }
    if ((first !== null && row[first] === null) || (second !== null && row[second] === null) ||
        (typeof key === "number" && row[key] === null)) { missing++; continue; }
    const n = first === null ? 1 : metric.kind === "ratioOfCounts" ? Number(String(row[first]) === metric.match) : numeric(row[first]);
    const d = second === null ? 1 : numeric(row[second]);
    if (n === null || d === null) throw new DatasetError("计算列含非数值或精度不可靠的编号，请核对字段。");
    if (d < 0) throw new DatasetError("比率分母列不能含负值。");
    const label: Record<string, SheetCell> = {};
    for (const [position, field] of dimensions.entries()) label[groupBy[position]] = row[field];
    const group = JSON.stringify(label);
    if (typeof key === "number") {
      const unique = JSON.stringify([period, row[key]]), signature = JSON.stringify([group, first === null ? null : row[first], d]);
      const existing = seen.get(unique);
      if (existing !== undefined) {
        if (existing !== signature) throw new DatasetError("同一期的去重键对应多个分组、状态或数值，请先确定唯一记录。");
        duplicates++;
        continue;
      }
      seen.set(unique, signature);
    }
    let id = ids.get(group);
    if (id === undefined) {
      id = ids.size;
      ids.set(group, id);
      if (id < limit && groupBy.length) names.push(label);
    }
    values.push({ period, segment: groupBy.length && id < limit ? id : -1, n, d });
  }
  const computed = await grouped(values, metric.kind);
  const total = computed.get(-1) ?? { previous: null, current: null };
  const available = total.current?.value != null && (!compare || total.previous?.value != null);
  if (missing) limitations.push("日期、计算值或去重键缺失的行已排除，不补零。");
  if (ratio && compare) limitations.push("分组分子变化表示数量增减，不表示对总体比率的因果贡献。");
  const groups = [], details = [];
  const includeTotals = !groupBy.length || wantTotals;
  const field = ratio ? "" : first === null ? "记录数" : headers[first] + (metric.kind === "average" ? "均值" : "合计");
  let formula = field;
  if (metric.kind === "ratioOfSums" && first !== null && second !== null) {
    formula = headers[first] + "合计 ÷ " + headers[second] + "合计";
  }
  if (metric.kind === "ratioOfCounts" && first !== null) {
    formula = headers[first] + "为“" + metric.match + "”的记录数 ÷ 有效记录数";
  }
  if (typeof key === "number") formula += "，" + (compare ? "每期" : "") + "按" + headers[key] + "去重";
  if (dimensions.length) {
    const names = [];
    for (const i of dimensions) names.push(headers[i]);
    formula += "，按" + names.join("、") + "分组";
  }
  const overall = comparison(total, ratio);
  if (includeTotals) details.push(detail("总计", overall, compare, ratio, field));
  let incomplete = false;
  for (const [id, group] of names.entries()) {
    const pair = computed.get(id);
    if (!pair) throw new DatasetError("分组数据不完整。");
    incomplete ||= pair.current?.value == null || (compare && pair.previous?.value == null);
    const stats = comparison(pair, ratio);
    const item = { group, ...(compare ? stats : pair.current) };
    groups.push(item);
    if (details.length < 8) {
      const labels = [];
      for (const name of Object.values(group)) labels.push(name ?? "（未填）");
      details.push(detail(labels.join(" / "), stats, compare, ratio, field));
    }
  }
  if (!available || incomplete) limitations.push("无有效记录或分母为零时数值未知，缺少任何一期时不计算差值。");
  const partial = incomplete || !!missing || windows?.clipped;
  const current = windows && display(windows.current), previous = windows?.previous && display(windows.previous);
  let summary = "共纳入 " + values.length + " 行记录。" + (ratio ? "比率单位为%，差值单位为百分点。" : "保留原始计量单位。");
  if (windows) {
    summary += "按北京时间统计，";
    if (compare) summary += "对比期" + (previous ? formatDiagnosisWindow(previous) : "无完整时段") + "，";
    summary += (compare ? "本期" : "统计期") + (current ? formatDiagnosisWindow(current) : "无完整时段") + "。";
  }
  const result: DatasetResult = {
    status: !available ? "unavailable" : partial ? "partial" : "ready",
    summary,
    data: { metric, groupBy, ...(includeTotals && { total: compare ? overall : total.current }), groups },
    coverage: { rows: rows.length, included: values.length, duplicates, missing, outside, groupCount: groupBy.length ? ids.size : 0,
      deduplicateBy: query.deduplicateBy, ...(windows && { periodField: query.periodField, timeZone: "Asia/Shanghai",
        granularity: windows.dayOnly ? "date" : "datetime", current, previous }) },
    limitations, truncated: false, details, metric: formula,
  };
  if (groupBy.length && (ids.size > limit || Buffer.byteLength(JSON.stringify(result)) > datasetLimits.resultBytes)) {
    result.truncated = true;
    if (available) result.status = "partial";
    limitations.push("按原表首次出现顺序仅展示部分分组，总计使用全部符合条件的记录。");
    while (groups.length && Buffer.byteLength(JSON.stringify(result)) > datasetLimits.resultBytes) {
      groups.pop();
      if (details.length > groups.length + Number(includeTotals)) details.pop();
    }
    if (!groups.length && !includeTotals) throw new DatasetError("分组字段内容过长，请缩短标签或仅计算总计。", 413);
  }
  return result;
}

/** 将实际纳入的区间投影到北京时间，空窗口显式标记为不可用。 */
function display(range: WindowBounds): Pick<B1Window, "start" | "end"> | null {
  return range.start === range.end ? null : { start: businessTimestamp(range.start), end: businessTimestamp(range.end) };
}

/** 解码获准的一页，字段描述与实际计算都使用完整行集，禁止将样本当作查询源。 */
export async function analyzeDataset(payload: Buffer, kind: DatasetKind, input: unknown,
  windows: { previous: B1Window; current: B1Window }): Promise<DatasetResult> {
  const [first, ...rows] = datasetLines(payload);
  const headers = z.array(z.string()).parse(first);
  if (kind === "describe_dataset") return describe(headers, rows, describeDatasetSchema.parse(input).sampleFields);
  const compare = kind === "compare_periods";
  const query = compare ? comparePeriodsSchema.parse(input) : aggregateDatasetSchema.parse(input);
  return calculate(headers, rows, query, compare, windows);
}
