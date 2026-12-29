/**
 * B1 经营报告生成。外部只选择结果和表达方式，标题、说明不会参与取值。
 * 仅生成离线 HTML 与有真实行集的工作簿，权限复核和文件登记由调用方在同一轮完成。
 */
import { z } from "zod";
import { ShopError } from "@/server/shops/http";
import { reportFacts, reportText, type ReportFacts, type ReportSource, type ResultTable } from "./report-facts";
import { reportWorkbook, type ReportCell, type ReportTable } from "./report-workbook";

export type { ReportSource };

/** 约束生成器输入为简短说明。程序按回执添加数字，说明不接受代码、链接、文件路径或数字。 */
function prose(value: string): boolean {
  return /^[\p{Script=Han}A-Za-z ，。、！？；：·“”‘’（）《》,!?-]+$/u.test(value) &&
    /[\p{Script=Han}A-Za-z]/u.test(value);
}
const section = z.strictObject({
  resultId: z.uuid().describe("本轮有效的表格统计、经营记录、客流或评价样本结果编号。"),
  chart: z.enum([
    /** 仅展示核对过的行列。 */
    "table",
    /** 对同一单位的实测指标绘制横向条形图，同时保留数据表。 */
    "bar",
  ]).optional().describe("省略时按实际数据绘图。无同单位可绘制指标时请用 table。"),
  note: z.string().trim().min(1).max(140).refine(prose, "请只填写不含数字、代码和网址的文字建议。")
    .optional().describe("简短建议。数值和时间由回执提供，勿写数字、代码或网址。"),
});

/** MCP 参数仅允许选择已核对的结果及安全文本，严格拒绝其他字段。 */
export const reportSchema = z.strictObject({
  title: z.string().trim().min(1).max(60).refine(prose, "标题请使用不含数字的文字。")
    .describe("报告标题，不含数字、扩展名、代码或链接。"),
  sections: z.array(section).min(1).max(6).refine(
    /** 一个结果只能引用一次，避免在同一份报告中重复计数。 */
    (sections: z.infer<typeof section>[]): boolean => {
      const ids = new Set<string>();
      for (const item of sections) ids.add(item.resultId);
      return ids.size === sections.length;
    }, "同一结果只可引用一次。",
  ),
});

/** 模型可选择的报告要素，不含任何数值、资源地址和样式表达式。 */
export type ReportInput = z.infer<typeof reportSchema>;
/** 待原子登记的报告内容，未核实明细时不生成空工作簿。 */
export interface GeneratedReport {
  title: string;
  html: Buffer;
  workbook?: Buffer;
  workbookMissing?: boolean;
  summary: string;
}

/** 所有来自文件、经营快照或文字说明的值都只能写入文本位置。 */
function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** 只映射显示类型，禁止把数字形状的编号或说明转换成图表数据。 */
function amount(cell: ReportCell): number | null {
  if (typeof cell === "number") return cell;
  if (cell && typeof cell === "object") return cell.percent;
  return null;
}

/** 按同单位数列绘制有共同零轴的内联 SVG。缺值只标未知，图示限量，完整行集另附表格。 */
function chart(table: ResultTable, index: number): string {
  if (!table.bars) return "";
  const { labels, values } = table.bars;
  const rows = table.rows.slice(0, 8);
  let min = 0, max = 0, observed = false;
  for (const row of rows) {
    for (const key of values) {
      const n = amount(row[key]);
      if (n === null) continue;
      observed = true;
      min = Math.min(n, min);
      max = Math.max(n, max);
    }
  }
  if (!observed) return "";
  const spread = max - min || 1;
  const zero = -min / spread * 100;
  let legend = "", content = "";
  for (const [i, key] of values.entries()) legend += '<span class="s' + i + '">' + escape(table.headers[key]) + '</span>';
  for (const row of rows) {
    const title = [];
    for (const label of labels) title.push(reportText(row[label]));
    content += '<div class="category"><strong>' + escape(title.join(" · ")) + '</strong><div>';
    for (const [i, key] of values.entries()) {
      const n = amount(row[key]);
      const bar = n === null ? "" : '<rect y="1" height="8" x="' + ((Math.min(0, n) - min) / spread * 100) +
        '" width="' + Math.abs(n) / spread * 100 + '" fill="currentColor"/>';
      content += '<div class="series s' + i + '"><svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">' +
        bar + '<path d="M' + zero + ' 0v10" stroke="#728190" stroke-width=".35"/></svg><b>' + escape(reportText(row[key])) + '</b></div>';
    }
    content += '</div></div>';
  }
  return '<div class="chart" id="chart-' + index + '"><div class="legend">' + legend +
    (rows.length < table.rows.length ? '图示前八项，详见下表' : '') + '</div>' + content + '</div>';
}

/** 使用可打印且能被 Word 导出器逐格提取的原生数据表，宽表允许在小屏内横向滚动。 */
function grid(table: ReportTable): string {
  let columns = "", body = "";
  for (const name of table.headers) columns += "<th>" + escape(name) + "</th>";
  for (const record of table.rows) {
    body += "<tr>";
    for (const cell of record) {
      const tag = amount(cell) === null ? "<td>" : '<td class="number">';
      body += tag + escape(reportText(cell)) + "</td>";
    }
    body += "</tr>";
  }
  return "<h3>" + escape(table.title) + '</h3><div class="grid"><table><thead><tr>' + columns + "</tr></thead><tbody>" +
    body + "</tbody></table></div>";
}

const css = `
*{box-sizing:border-box}body{margin:0;color:#153049;background:#eef3f5;font:15px/1.65 "Noto Sans CJK SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:980px;background:white;margin:auto;padding:38px 44px}
header{border-top:6px solid #07736c;border-bottom:1px solid #d7e2e8;padding:18px 0}
header p{font-weight:600;color:#07736c;letter-spacing:3px;margin:0}h1,h2,h3,p{margin:0}h1{font-size:31px;line-height:1.35;margin-top:5px}
section{margin:28px 0}h2{font-size:21px;line-height:1.5}h3{font-size:16px;margin:21px 0 8px}
.scope,.limit{font-size:13px;color:#4d6474;margin-top:7px}
.finding,.note{background:#eaf6f3;border-left:4px solid #07736c;padding:12px 16px;font-size:16px;margin:14px 0}
.note{background:#f6f7f9;border-color:#91a4b3;font-size:14px}
.chart{margin:16px 0;padding:16px;background:#f7fafb;break-inside:avoid}
.legend,.series,.category{display:grid;align-items:center;gap:12px}
.legend{display:flex;flex-wrap:wrap;font-size:13px;margin-bottom:12px}
.legend span:before{content:"";display:inline-block;width:11px;height:11px;background:currentColor;margin-right:6px}
.category{grid-template-columns:24% 1fr;padding:6px 0;font-size:14px}
.series{grid-template-columns:minmax(0,1fr) 7em;text-align:right;line-height:1.45}
.series svg{width:100%;height:14px;background:#e3ebed}.s0{color:#126f6a}.s1{color:#375ba4}
.grid{overflow-x:auto;margin:0 0 12px}table{width:100%;border-collapse:collapse;font-size:14px}
td,th{padding:8px;border-bottom:1px solid #d7e2e8;text-align:right;min-width:5em}
td:first-child,th:first-child{text-align:left}th{background:#203e59;color:white}tr:nth-child(even){background:#f5f8fa}
@media screen{td.number,th{white-space:nowrap}td:first-child,th:first-child{position:sticky;left:0}td:first-child{background:#fff}tr:nth-child(even) td:first-child{background:#f5f8fa}}
@media(max-width:600px){main{padding:16px}h1{font-size:25px}h2{font-size:19px}.chart{padding:12px}.category{grid-template-columns:1fr;gap:4px}.series{grid-template-columns:minmax(0,1fr) 6em}}
@media print{main{max-width:none;padding:0}.grid{overflow:visible}table{table-layout:fixed;font-size:12px}td,th{padding:6px 4px;min-width:0}
header,h2,h3,.scope{break-after:avoid}tr,.finding,.note{break-inside:avoid}}
`;

/** 核算摘要只从回执生成。去掉原始表格可能带入的 Markdown 链接、标签和换行。 */
function conclusion(facts: ReportFacts, allowance: number): string {
  const [first, ...other] = facts.findings;
  const text = [facts.title, first, facts.scope, ...other.slice(0, 3), ...facts.limitations];
  let summary = "";
  for (const item of text) {
    if (!item) continue;
    const next = item.replace(/\s+/g, " ").replace(/[<>\[\]#`*_~|\\]/g, " ").replaceAll("://", "：／／")
      .replaceAll("@", "＠").replace(/www\./gi, "www。");
    if (summary.length + next.length + 1 > allowance) continue;
    summary += (summary ? "　" : "") + next;
  }
  if (!summary) throw new ShopError(422, "指标名称过长，请缩短列名或减少报告小节。");
  return summary;
}

/** 新报告在 HTML 和工作簿中标明建议来源。版式只由服务端登记，旧版仅供缺件按原字节修复。 */
export const reportLayout = 2;
/** 最后一份未登记版式的报告退出后，移除首版及其修复分支。 */
export type ReportLayout = 1 | typeof reportLayout;

/** 从校验后的结果一次生成核算摘要、离线图表和工作簿，提交前仍须复查授权与取消状态。 */
export async function generateReport(
  input: ReportInput, sources: readonly ReportSource[], signal: AbortSignal, layout: ReportLayout = reportLayout,
): Promise<GeneratedReport> {
  signal.throwIfAborted();
  const checked = reportSchema.safeParse(input);
  if (!checked.success) throw new ShopError(422, "报告只接受文字标题、不重复的本轮结果编号、图表类型和无数字的建议。");
  const { title, sections } = checked.data;
  const receipts = new Map<string, ReportSource>();
  for (const source of sources) receipts.set(source.id, source);
  const label = layout === 1 ? "建议" : "助手建议";
  const summaryTable: ReportTable = { title: "报告摘要", headers: ["口径", "核算结果", "统计范围", "限制", label], rows: [] };
  const tables: ReportTable[] = [summaryTable], summaries = [];
  let content = "", hasDetails = false;
  for (const [i, item] of sections.entries()) {
    signal.throwIfAborted();
    const source = receipts.get(item.resultId);
    if (!source) throw new ShopError(422, "请选用本轮已核实的报告依据。");
    const facts = reportFacts(source);
    hasDetails ||= facts.hasDetails;
    const summary = conclusion(facts, Math.floor(1980 / sections.length));
    summaries.push(summary);
    summaryTable.rows.push([facts.title, facts.findings.slice(0, 4).join("\n"), facts.scope, facts.limitations.join("\n"), item.note ?? null]);
    content += "<section><h2>" + escape(facts.title) + '</h2><p class="scope">' + escape(facts.scope) + '</p>';
    if (facts.findings.length) content += '<p class="finding">' + escape(facts.findings[0]) + "</p>";
    let graph = "";
    for (const table of facts.tables) {
      if (!graph && item.chart !== "table") graph = chart(table, i);
      tables.push(table);
    }
    if (!graph && item.chart === "bar") throw new ShopError(422, "该结果没有适合条形图的可比数列，请使用 table。");
    content += graph;
    for (const table of facts.tables) content += grid(table);
    for (const reason of facts.limitations) content += '<p class="limit">' + escape(reason) + "</p>";
    if (item.note) content += '<p class="note">' + (layout === 1 ? "" : label + "：") + escape(item.note) + "</p>";
    content += "</section>";
  }
  const html = Buffer.from('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escape(title) +
    "</title><style>" + css + "</style></head><body><main><header><p>经营诊断报告</p><h1>" + escape(title) +
    "</h1></header>" + content + "</main></body></html>");
  const report: GeneratedReport = { title, html, summary: summaries.join("\n\n") };
  if (hasDetails) {
    try { report.workbook = await reportWorkbook(tables, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof ShopError) throw error;
      console.error("[B1] 工作簿生成失败，保留 HTML", error instanceof Error ? error.name : "unknown",
        error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 3) : undefined);
      report.workbookMissing = true;
    }
  }
  signal.throwIfAborted();
  return report;
}
