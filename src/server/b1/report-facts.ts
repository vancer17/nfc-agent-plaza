/**
 * B1 登记回执到报告的只读投影。按来源核对结构，只向 HTML 和 Excel 提供有明确单位的列，
 * 不使用摘要反推数值，不从原始附件或历史正文补齐缺失记录。
 */
import { z } from "zod";
import { formatDiagnosisTimestamp, formatDiagnosisWindow } from "@/domain/b1/evidence";
import { ShopError } from "@/server/shops/http";
import { supplementData, supplementDataSchema } from "./chat-supplement";
import { aggregateDatasetSchema, datasetResultSchema, metricComparisonSchema, metricValueSchema } from "./dataset-schema";
import type { ReportCell, ReportTable } from "./report-workbook";

/** 调用方已对本轮编号及依赖资料重新鉴权。原回执与参数取自同一条计算记录。 */
export interface ReportSource {
  id: string;
  operation: string;
  receipt: string;
  parameters: string;
}

/** 图表只借用表格中已核实的同行数据，列下标由对应来源确定。 */
export interface ResultTable extends ReportTable {
  bars?: { labels: number[]; values: number[] };
}

/** 单节报告的展示内容和真实行集。只有总体统计时可展示表格，但不能交付明细工作簿。 */
export interface ReportFacts {
  title: string;
  scope: string;
  findings: string[];
  tables: ResultTable[];
  limitations: string[];
  hasDetails: boolean;
}

const receiptSchema = datasetResultSchema.extend({
  resultId: z.uuid(), data: z.unknown(),
  sourceRefs: z.array(z.object({ sheet: z.string().optional(), version: z.int().optional() })),
});
type Receipt = z.infer<typeof receiptSchema>;
const record = z.record(z.string(), z.unknown());
const records = z.array(record);
const instant = z.iso.datetime({ offset: true });
const interval = z.object({ 开始: instant, 结束: instant });
const periodColumn = "统计时段（北京时间）";
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
/** 统一报告中的短小数显示，区分空值、百分数和真实的零。 */
export function reportText(cell: ReportCell): string {
  if (cell === null) return "未知";
  if (typeof cell === "string") return cell;
  const n = typeof cell === "number" ? cell : cell.percent;
  return (Math.abs(n) < 0.0001 ? String(n) : String(Number(n.toFixed(4)))) + (typeof cell === "number" ? "" : "%");
}

/** 统一保留显示名、分子分母和服务端计算的变化，绝不平均各组比率。 */
function dataset(source: ReportSource, receipt: Receipt): ReportFacts {
  const fields = z.object({ metric: aggregateDatasetSchema.shape.metric, groupBy: z.array(z.string()) });
  const params = fields.parse(JSON.parse(source.parameters));
  const data = fields.extend({ total: record.optional(), groups: records }).parse(receipt.data);
  if (JSON.stringify(params) !== JSON.stringify({ metric: data.metric, groupBy: data.groupBy })) {
    throw new ShopError(422, "指标与已核查的列不一致，请重新计算。");
  }
  const title = z.string().min(1).parse(receipt.metric);
  const ratio = data.metric.kind === "ratioOfSums" || data.metric.kind === "ratioOfCounts";
  const compare = source.operation === "compare_periods";
  const headers = ["分组"];
  if (compare) headers.push(...(ratio ? ["对比期分子", "对比期分母", "对比期比率"] : ["对比期"]));
  headers.push(...(ratio ? ["本期分子", "本期分母", "本期比率"] : ["本期"]));
  if (compare) headers.push(...(ratio ? ["变化（百分点）", "分子变化", "分母变化"] : ["变化"]));
  // 旧回执无相对变化率，补件沿用原始列序和字节。
  const hasRate = compare && ((data.total && "relativeChangePercent" in data.total) || data.groups.some(
    /** 不含总计的查询由分组回执决定列。 */
    (group: Record<string, unknown>): boolean => "relativeChangePercent" in group,
  ));
  if (hasRate) headers.push("相对变化率");
  const rows: ReportCell[][] = [], findings: string[] = [], notes: string[] = [];
  /** 只标记有缺口的期间。小计放在单独的说明列，避免图表将其误作完整数值。 */
  function gap(value: z.infer<typeof metricValueSchema> | null, prefix: string): string {
    if (!value?.missing) return "";
    const parts = [prefix + "缺 " + value.missing + " 笔"];
    if (value.knownSubtotal !== undefined) parts.push("已知小计 " + reportText(value.knownSubtotal));
    if (value.knownNumerator !== undefined) parts.push("已知分子小计 " + reportText(value.knownNumerator));
    if (value.knownDenominator !== undefined) parts.push("已知分母小计 " + reportText(value.knownDenominator));
    return parts.join("，");
  }
  /** 每期只映射已存在的数值。缺期或零分母保留空值。 */
  function period(value: z.infer<typeof metricValueSchema> | null): ReportCell[] {
    if (value?.missing && value.value !== null) throw new ShopError(422, "数据缺失时不能将小计作为完整数值。");
    if (!ratio) return [value?.value ?? null];
    if (!value) return [null, null, null];
    if (value.numerator === undefined || value.denominator === undefined ||
        (!value.missing && (value.numerator === null || value.denominator === null || (value.denominator === 0) !== (value.value === null)))) {
      throw new ShopError(422, "比率缺少可复核的分子或分母。");
    }
    return [value.numerator, value.denominator, value.value === null ? null : { percent: value.value }];
  }
  /** 以同一组原始量渲染报告正文，百分数的差值独立标注为百分点。 */
  function shown(cells: ReportCell[]): string {
    if (!ratio || cells[0] === null) return reportText(cells[0]);
    return reportText(cells[0]) + "/" + reportText(cells[1]) + "（" + reportText(cells[2]) + "）";
  }
  /** 合计与各组共用同一列定义，缺测时不补零或生成差值。 */
  function add(label: string, item: unknown): void {
    if (!compare) {
      const metric = metricValueSchema.parse(item);
      const current = period(metric);
      const note = gap(metric, "");
      notes.push(note);
      rows.push([label, ...current]);
      findings.push(label + "　" + shown(current) + (note ? "，" + note : ""));
      return;
    }
    const pair = metricComparisonSchema.parse(item);
    if ((pair.previous?.value == null || pair.current?.value == null) && (pair.change !== null || pair.relativeChangePercent != null)) {
      throw new ShopError(422, "缺少可比的两期数值。");
    }
    const previous = period(pair.previous), current = period(pair.current);
    const values = [label, ...previous, ...current, pair.change];
    if (ratio) values.push(pair.numeratorChange ?? null, pair.denominatorChange ?? null);
    const rate = pair.relativeChangePercent == null ? null : { percent: pair.relativeChangePercent };
    if (hasRate) values.push(rate);
    rows.push(values);
    const note = [gap(pair.previous, "对比期"), gap(pair.current, "本期")].filter(Boolean).join("，");
    notes.push(note);
    const change = pair.change === null ? "未知" : (pair.change > 0 ? "+" : "") + reportText(pair.change) + (ratio ? " 个百分点" : "");
    const relative = hasRate ? "，相对变化率 " + reportText(rate) : "";
    findings.push(label + "　" + shown(previous) + " → " + shown(current) + "，变化 " + change + relative + (note ? "，" + note : ""));
  }
  if (data.total) add("总计", data.total);
  for (const group of data.groups) {
    const labels = z.record(z.string(), scalar).parse(group.group), names = [];
    for (const field of data.groupBy) names.push(scalar.parse(labels[field]) ?? "（未填）");
    if (!names.length) throw new ShopError(422, "分组结果没有可核对的维度。");
    add(names.join(" / "), group);
  }
  if (notes.some(Boolean)) {
    headers.push("缺测与已知小计");
    for (const [index, row] of rows.entries()) row.push(notes[index]);
  }
  const unit = ratio ? 3 : 1;
  const bars = { labels: [0], values: compare ? [unit, unit * 2] : [unit] };
  const ref = receipt.sourceRefs[0];
  const scope = (ref?.sheet ? "工作表「" + ref.sheet + "」" + (ref.version ? " · 版本 " + ref.version : "") + "。" : "") + receipt.summary;
  return { title, scope, findings, tables: [{ title: compare ? "两期比较" : "统计结果", rows, headers, bars }],
    limitations: receipt.limitations, hasDetails: data.groups.length > 0 };
}

/** 把经营快照中允许展示的行列投影为原生单元格。百分数列和同单位图表列均显式指定。 */
function storeTable(title: string, input: unknown, headers: string[], series: string[] = [], percentages: string[] = []): ResultTable {
  const rows = [], values = [];
  for (const key of series) values.push(headers.indexOf(key));
  for (const row of records.parse(input)) {
    const cells: ReportCell[] = [];
    for (const key of headers) {
      const cell = scalar.parse(row[key] ?? null);
      if (cell === null) cells.push(null);
      else if (series.includes(key) || percentages.includes(key)) {
        const n = z.number().parse(cell);
        cells.push(percentages.includes(key) ? { percent: n } : n);
      } else if (typeof cell === "boolean") cells.push(cell ? "是" : "否");
      else cells.push(cell);
    }
    if (!cells[0]) throw new ShopError(422, "记录缺少门店或来源，无法复核。");
    rows.push(cells);
  }
  return { title, headers, rows, bars: values.length ? { labels: [0, 1], values } : undefined };
}

/** 只比较明确标注期次且范围、指标、单位及填报口径相同的记录，精确时间留在对应明细行。 */
function supplement(receipt: Receipt): ReportFacts {
  const title = "经营补录";
  const { 经营者填报: entries, 同期变化 } = supplementDataSchema.parse(receipt.data);
  const rows = [], findings = [], units = new Set<string>();
  for (const item of entries) {
    const range = formatDiagnosisWindow({ start: item.开始, end: item.结束 });
    rows.push([item.门店, item.指标, item.期次, item.数值, item.单位, item.范围, item.来源, range]);
    units.add(item.单位);
  }
  for (const item of 同期变化 ?? supplementData(entries).同期变化) {
    const { 上期, 本期, 变化率百分数 } = item;
    const parts = [item.范围 + item.指标];
    if (上期 !== null) parts.push("上期 " + 上期 + " " + item.单位);
    if (本期 !== null) parts.push("本期 " + 本期 + " " + item.单位);
    if (上期 !== null && 本期 !== null && item.变化 !== null) {
      // 历史补件需复现原摘要的浮点舍入；最后一份不含同期变化的报告退出后移除此分支。
      const change = 同期变化 ? item.变化 : Number((本期 - 上期).toPrecision(15));
      parts.push(change === 0 ? "持平" : (change > 0 ? "增加 " : "减少 ") + reportText(Math.abs(change)) + " " + item.单位);
      if (同期变化) parts.push("相对变化率 " + reportText(变化率百分数 === null ? null : { percent: 变化率百分数 }));
    }
    findings.push(parts.join("，") + "（" + item.来源 + "）");
  }
  const bars = units.size === 1 ? { labels: [1, 2], values: [3] } : undefined;
  const value = bars ? "数值（" + entries[0].单位 + "）" : "数值";
  const headers = ["门店", "指标", "期次", value, "单位", "范围", "来源", periodColumn];
  return { title, scope: receipt.summary, findings, tables: [{ title, headers, rows, bars }],
    limitations: receipt.limitations, hasDetails: true };
}

/** 只解析系统回执中带时区的区间，供填报明细和各来源统计范围使用。 */
function reportWindow(value: unknown): string {
  const { 开始, 结束 } = interval.parse(value);
  return formatDiagnosisWindow({ start: 开始, end: 结束 });
}

/** 选择真实存在的业务行。不同指标分别存表，重叠填报不累加，入口的进出人次不作独立顾客数。 */
function business(operation: string, receipt: Receipt): ReportFacts {
  if (operation === "supplement") return supplement(receipt);
  const tables: ResultTable[] = [], findings: string[] = [];
  const scope = [receipt.summary];
  // 未标时区的旧回执仅在按原件摘要补件时保留原列与范围，最后一份此类登记移除后可删除该兼容路径。
  const zone = z.literal("北京时间").optional().parse(receipt.coverage.时区);
  let title: string;
  if (operation === "get_business_records") {
    title = "经营记录";
    const data = record.parse(receipt.data);
    const measures = records.parse(data.经营者填报);
    // 未覆盖完整小时或自然日的来源不生成明细表，统计缺口仍由回执的限制说明保留。
    for (const key of ["点位访问", "顾客反馈", "会员", "评价任务"]) {
      if (data[key] === null) data[key] = [];
    }
    if (zone) for (const item of measures) item[periodColumn] = reportWindow(item);
    const timeColumns = zone ? [periodColumn] : ["开始", "结束"];
    const visits = storeTable("点位访问", data.点位访问, ["门店", "点位", "访问次数"], ["访问次数"]);
    const feedback = storeTable("顾客反馈", data.顾客反馈, ["门店", "类型", "数量"], ["数量"]);
    const members = storeTable("会员", data.会员, ["门店", "点位", "新会员卡", "选择每周"], ["新会员卡", "选择每周"]);
    const tasks = storeTable("评价任务", data.评价任务, ["门店", "点位", "已开始", "已提交评价"], ["已开始", "已提交评价"]);
    tables.push(visits, feedback, members, tasks,
      storeTable("经营者填报", measures, ["门店", "指标", "数值", "单位", "范围", "来源", ...timeColumns]));
    if (data.同期变化) {
      tables.push(storeTable("经营记录同期变化", data.同期变化, ["门店", "指标", "单位", "分组", "上期", "本期", "变化", "变化率百分数"],
        [], ["变化率百分数"]));
    }
    // 新摘要已标明查询时段。向内对齐的小时和日边界仅在确有对应统计行时展示。
    const ranges = [];
    if (!zone || visits.rows.length) ranges.push("点位访问");
    if (!zone || feedback.rows.length || members.rows.length || tasks.rows.length) ranges.push("按日汇总");
    if (!zone) ranges.push("查询时段");
    for (const key of ranges) {
      if (!receipt.coverage[key]) continue;
      scope.push(key + "　" + reportWindow(receipt.coverage[key]));
    }
  } else if (operation === "get_traffic_summary") {
    title = "区域客流";
    const columns = ["平均在场人数", "有人时段占比", "观测分钟"];
    tables.push(storeTable(title, receipt.data, ["门店", "区域", ...columns], ["平均在场人数"], ["有人时段占比"]));
    const hourly = [], hour = zone ? "时段（北京时间）" : "时段";
    for (const row of records.parse(receipt.data)) {
      for (const item of records.parse(row.按小时)) hourly.push({ ...item, 门店: row.门店, 区域: row.区域, [hour]: item.时段 });
    }
    tables.push(storeTable("分时客流", hourly, ["门店", "区域", hour, ...columns], [], ["有人时段占比"]));
  } else if (operation === "compare_traffic_periods" && !Array.isArray(receipt.data)) {
    title = "入口同期客流";
    const series = ["上期进店人次", "本期进店人次"];
    const rates = ["进店变化率百分数", "出店变化率百分数"];
    tables.push(storeTable(title, record.parse(receipt.data).入口对比,
      ["门店", "入口", "共同有效分钟", ...series, "上期出店人次", "本期出店人次", "进店变化人次", "出店变化人次", ...rates, "可比较"], series, rates));
  } else if (operation === "compare_traffic_periods") {
    title = "同期客流";
    const series = ["对比期平均在场人数", "本期平均在场人数"], percentages = ["对比期有人时段占比", "本期有人时段占比"];
    tables.push(storeTable(title, receipt.data, ["门店", "区域", ...series, "变化人数", ...percentages, "共同观测分钟", "可比较"], series, percentages));
  } else if (operation === "get_entrance_flow") {
    title = "入口客流";
    tables.push(storeTable(title, receipt.data, ["门店", "入口", "进入人次", "离开人次", "观测分钟", "可靠", "提示"], ["进入人次", "离开人次"]));
  } else if (operation === "get_store_overview") {
    title = "门店概况";
    const shops = records.parse(record.parse(receipt.data).门店);
    const refreshed = zone ? "快照生成时间（北京时间）" : "快照生成时间";
    if (zone) {
      for (const shop of shops) shop[refreshed] = formatDiagnosisTimestamp(Date.parse(instant.parse(shop.快照生成时间)));
    }
    tables.push(storeTable(title, shops, ["门店", "业态", "营业时间", refreshed]));
  } else if (operation === "reviews") {
    title = "评价样本";
    const { matches } = z.object({ matches: z.object({ rows: records }) }).parse(receipt.data);
    const samples = [];
    for (const row of matches.rows) samples.push({ 引用: row.ref, 来源: row.source, 日期: row.date, 评分: row.stars, 原文: row.text });
    tables.push(storeTable("评价样本", samples, ["引用", "来源", "日期", "评分", "原文"]));
  } else throw new ShopError(422, "请提供本轮统计、经营记录或评价样本的结果编号。");

  const populated = [];
  for (const table of tables) {
    const [first] = table.rows;
    if (!first) continue;
    populated.push(table);
    if (operation === "reviews") continue;
    const facts = [];
    for (const [i, cell] of first.entries()) {
      if (cell !== null) facts.push((i < 2 ? "" : table.headers[i] + " ") + reportText(cell));
    }
    findings.push(table.title + "　" + facts.join(" · "));
  }
  if (operation === "get_entrance_flow" || operation === "compare_traffic_periods") {
    for (const row of records.parse(receipt.coverage.门店)) {
      const shop = z.object({ 门店: z.string(), 查询时段: z.string().nullable(), 对比时段: z.string().nullable().optional() }).parse(row);
      scope.push(shop.门店 + (zone ? "（北京时间）" : "") + "　" +
        (shop.对比时段 ? shop.对比时段 + " → " : "") + (shop.查询时段 ?? "无覆盖"));
    }
  }
  return { title, scope: scope.join("　"), findings, tables: populated, limitations: receipt.limitations, hasDetails: true };
}

/** 核对回执编号、状态和操作后选择列。禁止把目录、缺测结果或空行作为报告事实。 */
export function reportFacts(source: ReportSource): ReportFacts {
  try {
    const receipt = receiptSchema.parse(JSON.parse(source.receipt));
    if (receipt.resultId !== source.id || receipt.status === "unavailable") throw new ShopError(422, "报告需要本轮可用的统计结果。");
    const result = source.operation === "aggregate_dataset" || source.operation === "compare_periods"
      ? dataset(source, receipt) : business(source.operation, receipt);
    if (!result.tables[0]?.rows.length) throw new ShopError(422, "该结果没有可复核的记录，请更换依据。");
    if (receipt.truncated) result.limitations.unshift("仅列出已返回的记录，未展开完整明细。");
    if (receipt.status === "partial") result.limitations.unshift("此项仅有部分覆盖，请结合统计限制解读。");
    return result;
  } catch (error) {
    if (error instanceof ShopError) throw error;
    throw new ShopError(422, "统计回执字段不完整，请重新核算再生成报告。");
  }
}
