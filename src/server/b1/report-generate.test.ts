/**
 * B1 真实报告导出。合成经营回执经服务端图表、工作簿和 Chromium 渲染后反向核对，
 * 不连接商户库或模型，PDF 和 Word 在已安装浏览器时使用真实沙箱。
 */
// @vitest-environment node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import ExcelJS from "exceljs";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import { legacyEntries } from "@/test/b1-supplement";
import { supplementData, supplementPrompt } from "./chat-supplement";
import { parseDatasets, queryDataset } from "./dataset";
import { generateReport, reportSchema, type ReportInput, type ReportSource } from "./report-generate";
import { renderReport, staticReportCsp } from "./report-render";
import * as workbook from "./report-workbook";

const signal = new AbortController().signal;
const title = "预约与经营周报";
const windows = diagnosisWindows("lastWeek", new Date("2026-12-08T11:00:00Z"));

/** 生成与登记结构相同的经营回执，原始量不通过报表工具参数传递。 */
function source(operation: string, data: object, coverage: object = {}): ReportSource {
  const id = randomUUID();
  const receipt = JSON.stringify({ resultId: id, data, status: "ready", summary: "本轮统计。",
    coverage, limitations: [], truncated: false, sourceRefs: [{ snapshot: "仅供内部核验" }] });
  return { id, operation, receipt, parameters: "{}" };
}

/** 经真实 CSV 解析、DuckDB 比率计算得到表格回执。 */
async function bookings(): Promise<ReportSource> {
  const table = "起始日,渠道,预约,取消\n2026-11-23,线上,50,4\n2026-11-23,门店,30,2\n2026-11-30,线上,60,8\n2026-11-30,门店,40,2";
  const [{ payload }] = await parseDatasets("预约.csv", Buffer.from(table), signal);
  if (!payload) throw new Error("预约数据未读出");
  const params = { datasetId: randomUUID(), periodField: "c1", groupBy: ["c2"],
    metric: { kind: "ratioOfSums", numerator: "c4", denominator: "c3" } };
  const result = await queryDataset("compare_periods", params, payload, windows, signal);
  const id = randomUUID();
  return { id, operation: "compare_periods", parameters: JSON.stringify(params),
    receipt: JSON.stringify({ ...result, resultId: id, sourceRefs: [{ fileId: randomUUID(), version: 1, sheet: "预约" }] }) };
}

it("只接收本轮回执，不接受数字、网址、代码、图表数据、重复编号或错绑来源",
  /** 模型、缺失授权和回执不一致分别在输入边界和取数边界拒绝。 */
  async (): Promise<void> => {
    const resultId = randomUUID(), part = { resultId };
    for (const section of [
      { values: [5] }, { chart: "script" }, { note: "https://example.test" }, { note: "增长999%" }, { note: "<script>" },
    ]) expect(reportSchema.safeParse({ title, sections: [{ ...part, ...section }] }).success).toBe(false);
    expect(reportSchema.safeParse({ title: "随意替代100", sections: [part] }).success).toBe(false);
    expect(reportSchema.safeParse({ title, sections: [part], layout: 1 }).success).toBe(false);
    expect(reportSchema.safeParse({ title, sections: [part, part] }).success).toBe(false);
    const input = { title, sections: [part] };
    await expect(generateReport(input, [], signal)).rejects.toThrow("本轮");
    await expect(generateReport(input, [{ ...source("get_store_overview", {}), id: resultId }], signal)).rejects.toThrow("统计结果");
    const entry = source("get_store_overview", { 门店: [{ 门店: "测试商户" }] });
    await expect(generateReport({ title, sections: [{ resultId: entry.id, chart: "bar" }] }, [entry], signal))
      .rejects.toThrow("条形图");
    await expect(generateReport(input, [], AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  },
);

it("长指标名和多章节独立于摘要，分页与工作簿保留末节的每一行",
  /** 合成逐节不同的统计回执，核对摘要按实际字节收束，跨页时末节数值仍可回查。 */
  async (): Promise<void> => {
    const sources: ReportSource[] = [], sections: ReportInput["sections"] = [];
    const params = { metric: { kind: "sum", field: "c2" }, groupBy: ["c1"] };
    const metric = "外卖与堂食订单的已收营业额".repeat(8);
    for (let i = 1; i <= 120; i++) {
      const groups = [{ group: { c1: "渠道" + i }, rows: 1, value: 32600 + i }];
      const record = source("aggregate_dataset", { ...params, groups });
      record.parameters = JSON.stringify(params);
      record.receipt = JSON.stringify({ ...JSON.parse(record.receipt), metric });
      sources.push(record);
      sections.push({ resultId: record.id, chart: "table" });
    }
    const input = { title: "本店渠道经营周报".repeat(7), sections };
    const result = await generateReport(input, sources, signal);
    expect(result.summary).toContain("渠道1");
    expect(result.summary).toContain("完整 120 节见报告");
    expect(result.summary).not.toContain("32720");
    expect(Buffer.byteLength(JSON.stringify(result.summary))).toBeLessThan(executionLimits.receiptBytes);
    const html = result.html.toString();
    expect(html.match(/<section\b/g)).toHaveLength(120);
    expect(html).toContain("break-before:page");
    expect(html).toContain("32720");
    if (!result.workbook) throw new Error("末节未生成明细");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(result.workbook).buffer);
    expect(book.getWorksheet("报告摘要")?.getCell("A121").value).toBe(metric);
    expect(book.getWorksheet("统计结果-120")?.getCell("B2").value).toBe(32720);
  }, 20000,
);

it("转义后跨页的长表保留完整行，首节文字超过摘要容量时仍交付原文",
  /** 用字节膨胀明显的原始分组名检验分段，统计回执本身仍符合工具传输边界。 */
  async (): Promise<void> => {
    const params = { metric: { kind: "sum", field: "c2" }, groupBy: ["c1"] };
    const groups = [];
    for (let i = 1; i <= 30; i++) groups.push({ group: { c1: "范围" + i + "&".repeat(300) }, rows: 1, value: 5300 + i });
    const record = source("aggregate_dataset", { ...params, groups });
    const metric = "营业额".repeat(500);
    record.parameters = JSON.stringify(params);
    record.receipt = JSON.stringify({ ...JSON.parse(record.receipt), metric });
    expect(Buffer.byteLength(record.receipt)).toBeLessThan(executionLimits.receiptBytes);
    const report = await generateReport({ title, sections: [{ resultId: record.id, chart: "table" }] }, [record], signal);
    const html = report.html.toString();
    expect(report.summary).toContain("见报告");
    expect(html).toContain(metric);
    expect(html).toContain("统计结果（续）");
    expect(html.match(/<thead>/g)?.length).toBeGreaterThan(1);
    expect(html.match(/<td>范围\d+(&amp;){300}<\/td>/g)).toHaveLength(30);
    expect(html).toContain("5330");
  },
);

it("无分组统计只给已核实总计，不虚构可下载明细",
  /** 同一原始回执在结果不可用时不得交付已完成报告。 */
  async (): Promise<void> => {
    const params = { metric: { kind: "sum", field: "c2" }, groupBy: [] };
    const item = source("aggregate_dataset", { ...params, total: { rows: 7, value: 0 }, groups: [] });
    item.parameters = JSON.stringify(params);
    const receipt = { ...JSON.parse(item.receipt), metric: "订单合计" };
    item.receipt = JSON.stringify(receipt);
    const input = { title, sections: [{ resultId: item.id }] };
    const report = await generateReport(input, [item], signal);
    expect(report.summary).toContain("总计 0");
    expect(report.workbook).toBeUndefined();
    expect(report.workbookMissing).toBeUndefined();
    item.receipt = JSON.stringify({ ...receipt, status: "unavailable" });
    await expect(generateReport(input, [item], signal)).rejects.toThrow("统计结果");
  },
);

it("缺金额时摘要、图表和明细仅保留已知小计；同一笔实收为零时给出实际降幅",
  /** 完整走 CSV、两期计算与工作簿输出，确认未知数不进入可比较的数值列。 */
  async (): Promise<void> => {
    const rows = "日期,渠道,实收元\n2026-11-23,堂食,100\n2026-11-23,外卖,100\n2026-11-30,堂食,100\n2026-11-30,外卖,";
    const params = { datasetId: randomUUID(), periodField: "c1", groupBy: ["c2"], metric: { kind: "sum", field: "c3" } };
    for (const amount of ["", "0"]) {
      const [{ payload }] = await parseDatasets("实收.csv", Buffer.from(rows + amount), signal);
      if (!payload) throw new Error("未取得实收表");
      const result = await queryDataset("compare_periods", params, payload, windows, signal);
      const id = randomUUID();
      const item = { id, operation: "compare_periods", parameters: JSON.stringify(params),
        receipt: JSON.stringify({ ...result, resultId: id, sourceRefs: [{ sheet: "CSV" }] }) };
      const report = await generateReport({ title, sections: [{ resultId: id }] }, [item], signal);
      if (!report.workbook) throw new Error("缺少实收明细");
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(new Uint8Array(report.workbook).buffer);
      const sheet = book.getWorksheet("两期比较");
      expect(sheet?.getCell("D3").value).toBe(0);
      if (amount === "") {
        expect(report.summary).toContain("总计 200 → 未知，变化 未知");
        expect(report.summary).toContain("本期缺 1 笔，已知小计 100");
        expect(report.html.toString()).not.toContain("-100");
        for (const coord of ["C2", "D2", "E2", "C4", "D4", "E4"]) expect(sheet?.getCell(coord).value).toBeNull();
        expect(sheet?.getCell("F2").value).toContain("已知小计 100");
      } else {
        expect(report.summary).toContain("总计 200 → 100，变化 -100，相对变化率 -50%");
        expect(sheet?.getCell("C4").value).toBe(0);
        expect(sheet?.getCell("D2").value).toBe(-100);
        expect(sheet?.getCell("E2").value).toBe(-0.5);
      }
    }
  }, 20000,
);

it("历史比较回执补件保持原有列数，不回填原本没有的变化率",
  /** 补件读取固定回执，不能用新计算规则重写旧报告。 */
  async (): Promise<void> => {
    const params = { metric: { kind: "sum", field: "c2" }, groupBy: [] };
    const record = source("compare_periods", { ...params, groups: [],
      total: { previous: { rows: 1, value: 100 }, current: { rows: 1, value: 80 }, change: -20 } });
    record.parameters = JSON.stringify(params);
    record.receipt = JSON.stringify({ ...JSON.parse(record.receipt), metric: "实收元合计" });
    const report = await generateReport({ title, sections: [{ resultId: record.id }] }, [record], signal);
    expect(report.html.toString()).toContain("<th>分组</th><th>对比期</th><th>本期</th><th>变化</th></tr>");
    expect(report.summary).toContain("总计 100 → 80，变化 -20");
    expect(report.summary).not.toContain("变化率");
  },
);

it("经营记录与门线同期比较保留真实零、无法比较的空值和各自百分数",
  /** 同一份工作簿中不同来源分别成表，入口人数不混入点位访问。 */
  async (): Promise<void> => {
    const record = source("get_business_records", { 点位访问: [], 会员: [], 评价任务: [], 顾客反馈: [], 经营者填报: [],
      同期变化: [{ 门店: "本店", 指标: "访问次数", 单位: "次", 分组: "北门", 上期: 100, 本期: 70, 变化: -30, 变化率百分数: -30 }] });
    const door = source("compare_traffic_periods", {
      入口对比: [{ 门店: "本店", 入口: "北门", 共同有效分钟: 10, 可比较: true,
        上期进店人次: 0, 本期进店人次: 5, 进店变化人次: 5, 进店变化率百分数: null,
        上期出店人次: 20, 本期出店人次: 30, 出店变化人次: 10, 出店变化率百分数: 50 }],
    }, { 门店: [{ 门店: "本店", 查询时段: "周一", 对比时段: "上周一" }] });
    const report = await generateReport({ title, sections: [{ resultId: record.id }, { resultId: door.id }] }, [record, door], signal);
    if (!report.workbook) throw new Error("缺少同比明细");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(report.workbook).buffer);
    expect(book.getWorksheet("经营记录同期变化")?.getCell("H2").value).toBe(-0.3);
    const entrance = book.getWorksheet("入口同期客流");
    expect(entrance?.getCell("D2").value).toBe(0);
    expect(entrance?.getCell("J2").value).toBeNull();
    expect(entrance?.getCell("K2").value).toBe(0.5);
    expect(entrance?.getCell("L2").value).toBe("是");
  },
);

it("经营记录按真实行集分表，隔离 HTML、公式和内部标识，重复生成保留相同字节",
  /** 原始点位名称包含等号和标签时也只能显示为文字，零值与空白分开。 */
  async (): Promise<void> => {
    const point = '=1+2<script>alert("test")</script>';
    const record = source("get_business_records", {
      点位访问: [{ 门店: "本店", 点位: point, 访问次数: 0 }], 评价任务: [{ 门店: "本店", 点位: "入口", 已开始: 3, 已提交评价: null }],
      经营者填报: [], 会员: [], 顾客反馈: [],
    });
    const input = { title, sections: [{ resultId: record.id }] };
    const report = await generateReport(input, [record], signal);
    expect(report.html.toString()).toContain("&lt;script&gt;");
    expect(report.html.toString()).not.toMatch(/<script>|仅供内部核验/);
    if (!report.workbook) throw new Error("缺少明细工作簿");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(report.workbook).buffer);
    expect(book.worksheets).toHaveLength(3);
    expect(book.getWorksheet("点位访问")?.getCell("B2").value).toBe(point);
    expect(book.getWorksheet("点位访问")?.getCell("B2").type).toBe(ExcelJS.ValueType.String);
    expect(book.getWorksheet("点位访问")?.getCell("C2").value).toBe(0);
    expect(book.getWorksheet("评价任务")?.getCell("D2").value).toBeNull();
    const repaired = await generateReport(input, [record], signal);
    expect(report.workbook.equals(repaired.workbook ?? Buffer.alloc(0))).toBe(true);
  },
);

it("助手建议单独标注，不改变核算摘要、核算列和原始明细",
  /** 同一回执分别生成有无建议的报告，核实模型文字不能转为核算事实。 */
  async (): Promise<void> => {
    const record = source("get_store_overview", { 门店: [{ 门店: "示例门店", 业态: "餐饮" }] });
    const note = "客流翻倍，建议增设收银台。";
    const resultId = record.id;
    const plain = await generateReport({ title, sections: [{ resultId }] }, [record], signal);
    const input = { title, sections: [{ resultId, note }] };
    const report = await generateReport(input, [record], signal);
    expect(report.summary).toBe(plain.summary);
    expect(report.summary).not.toContain(note);
    expect(report.html.toString()).toContain('<p class="note">助手建议：' + note + "</p>");
    if (!report.workbook) throw new Error("缺少明细工作簿");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(report.workbook).buffer);
    const sheet = book.getWorksheet("报告摘要");
    expect(sheet?.getCell("E1").value).toBe("助手建议");
    expect(sheet?.getCell("E2").value).toBe(note);
    expect(String(sheet?.getCell("B2").value)).not.toContain(note);
    expect(book.getWorksheet("门店概况")?.getCell("A2").value).toBe("示例门店");
    const original = await generateReport(input, [record], signal, 1);
    expect(original.html.toString()).toContain('<p class="note">' + note + "</p>");
    if (!original.workbook) throw new Error("缺少原版工作簿");
    const archived = new ExcelJS.Workbook();
    await archived.xlsx.load(new Uint8Array(original.workbook).buffer);
    expect(archived.getWorksheet("报告摘要")?.getCell("E1").value).toBe("建议");
  },
);

it("经营报告和工作簿按北京时间区分完整自然日与当天截止时刻，保留形似时间的用户原文",
  /** 快照时刻、完整日与未满日的原始区间分别投影，时间精度和左闭右开口径均可复核。 */
  async (): Promise<void> => {
    const raw = "2026-12-27T16:00:00.000Z";
    const current = { 开始: "2026-12-28T00:00:00.000+08:00", 结束: "2026-12-28T20:09:46.125+08:00" };
    const day = { 开始: "2026-12-27T00:00:00.000+08:00", 结束: current.开始 };
    const item = { 门店: "本店", 指标: "营业额", 单位: "元", 范围: raw, 来源: "按记录填报" };
    const store = source("get_store_overview", {
      门店: [{ 门店: "本店", 快照生成时间: raw }], 统计截止时间: current.结束,
    }, { 时区: "北京时间" });
    const record = source("get_business_records", {
      点位访问: [], 会员: [], 顾客反馈: [{ 门店: "本店", 类型: "建议", 数量: 2 }], 评价任务: [],
      经营者填报: [{ ...item, ...day, 数值: 20 }, { ...item, ...current, 数值: 0 }],
    }, { 时区: "北京时间", 按日汇总: day, 点位访问: { 开始: day.开始, 结束: "2026-12-28T20:00:00.000+08:00" },
      查询时段: { 开始: day.开始, 结束: current.结束 } });
    const input = { title, sections: [{ resultId: store.id }, { resultId: record.id }] };
    const report = await generateReport(input, [store, record], signal);
    const html = report.html.toString();
    expect(html).toContain("快照生成时间（北京时间）");
    expect(html).toContain("按日汇总　2026年12月27日（全天）");
    expect(html).not.toContain("点位访问");
    expect(html).toContain("2026/12/28 00:00:00 起，至 2026/12/28 20:09:46.125 之前");
    expect(html).not.toContain("2026年12月28日（全天）");
    if (!report.workbook) throw new Error("缺少明细工作簿");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(report.workbook).buffer);
    expect(book.getWorksheet("门店概况")?.getCell("D2").value).toBe("2026/12/28 00:00:00");
    const sheet = book.getWorksheet("经营者填报");
    expect(sheet?.getCell("G1").value).toBe("统计时段（北京时间）");
    expect(sheet?.getCell("G2").value).toBe("2026年12月27日（全天）");
    expect(sheet?.getCell("G3").value).toBe("2026/12/28 00:00:00 起，至 2026/12/28 20:09:46.125 之前");
    expect(sheet?.getCell("E2").value).toBe(raw);
    expect(sheet?.getCell("C3").value).toBe(0);
  },
);

it("不足完整小时和自然日时仅导出实际填报，未统计的来源不生成空表或零值",
  /** 用半小时内的一笔真实零值核对报告表格，其他来源无法统计不影响经营者填报。 */
  async (): Promise<void> => {
    const range = { 开始: "2026-12-28T00:00:00.000+08:00", 结束: "2026-12-28T00:30:00.000+08:00" };
    const record = source("get_business_records", {
      点位访问: null, 会员: null, 顾客反馈: null, 评价任务: null,
      经营者填报: [{ ...range, 门店: "本店", 指标: "营业额", 单位: "元", 范围: "全店", 来源: "按记录填报", 数值: 0 }],
    }, { 时区: "北京时间", 查询时段: range, 点位访问: null, 按日汇总: null });
    const report = await generateReport({ title, sections: [{ resultId: record.id }] }, [record], signal);
    expect(report.html.toString()).not.toMatch(/点位访问|顾客反馈|会员|评价任务/);
    if (!report.workbook) throw new Error("缺少填报明细");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(report.workbook).buffer);
    expect(book.worksheets).toMatchObject([{ name: "报告摘要" }, { name: "经营者填报" }]);
    expect(book.getWorksheet("经营者填报")?.getCell("C2").value).toBe(0);
  },
);

it("历史报告缺件按原回执保留起止两列及 UTC 原值",
  /** 已登记报告校验原件字节，旧版范围和列结构不能按新报告展示重新排版。 */
  async (): Promise<void> => {
    const range = { 开始: "2026-12-27T16:00:00.000Z", 结束: "2026-12-28T12:09:46.000Z" };
    const record = source("get_business_records", {
      点位访问: [], 会员: [], 顾客反馈: [], 评价任务: [],
      经营者填报: [{ 门店: "本店", 指标: "营业额", 单位: "元", 范围: "全店", 来源: "按记录填报", 数值: 5, ...range }],
    }, { 查询时段: range });
    const report = await generateReport({ title, sections: [{ resultId: record.id }] }, [record], signal);
    expect(report.html.toString()).toContain("查询时段　2026/12/28 00:00:00 起，至 2026/12/28 20:09:46 之前");
    expect(report.html.toString()).toContain("<th>开始</th><th>结束</th>");
    expect(report.html.toString()).toContain("<td>" + range.开始 + "</td><td>" + range.结束 + "</td>");
  },
);

it("补录的两期、原单位与估算说明一起交付，混合单位不能拼成一幅图",
  /** 时间从每条原始填报恢复，单期缺测不作零值。 */
  async (): Promise<void> => {
    const row = { 门店: "本店", 指标: "成交额", 单位: "元", 范围: "堂食", 来源: "商家估算" };
    const before = { ...row, 期次: "上期", 开始: windows.previous.start, 结束: windows.previous.end, 数值: 50 };
    const now = { ...row, 期次: "本期", 开始: windows.current.start, 结束: windows.current.end, 数值: 65 };
    const paired = source("supplement", { 经营者填报: [before, now] });
    const compared = await generateReport({ title, sections: [{ resultId: paired.id }] }, [paired], signal);
    expect(compared.summary).toContain("堂食成交额，上期 50 元，本期 65 元，增加 15 元（商家估算）");
    expect(compared.summary).not.toContain("2026年");
    expect(compared.html.toString()).toContain("2026年11月23日");
    expect(compared.html.toString()).toContain("2026年11月30日");
    expect(compared.html.toString()).toContain("上期 50 元，本期 65 元");
    const mixed = source("supplement", { 经营者填报: [before, { ...now, 指标: "人数", 单位: "人" }] });
    await expect(generateReport({ title, sections: [{ resultId: mixed.id, chart: "bar" }] }, [mixed], signal)).rejects.toThrow("条形图");
  },
);

it("旧补录回执在模型输入和报告中使用同一份差额与变化率，单期、零基期和不同来源分开",
  /** 写入真实内存 SQLite 回执再取提示，覆盖未保存的临时补录和原始来源发生变化的对照。 */
  async (): Promise<void> => {
    const db = new DatabaseSync(":memory:");
    try {
      const entries = legacyEntries("lastWeek", "2026-12-08T11:00:00Z", {
        scope: "午市", estimated: false, saveToShop: false, metrics: [
          { metric: "revenue", previous: 0.1, current: 0.3 }, { metric: "orders", previous: 0, current: 5 },
          { metric: "visitors", current: 3 },
        ],
      });
      const data = supplementData(entries);
      const record = source("supplement", data);
      db.exec("CREATE TABLE b1_run_results(run TEXT,operation TEXT,receipt TEXT)");
      db.prepare("INSERT INTO b1_run_results VALUES (?,?,?)").run("本轮", "supplement", record.receipt);
      expect(supplementPrompt(db, "本轮")?.同期变化).toEqual([
        { 指标: "成交额", 变化: 0.2, 变化率百分数: 200 }, { 指标: "已支付订单", 变化: 5, 变化率百分数: null },
        { 指标: "实际进店人数", 变化: null, 变化率百分数: null },
      ]);
      const report = await generateReport({ title, sections: [{ resultId: record.id }] }, [record], signal);
      expect(report.summary).toContain("增加 0.2 元，相对变化率 200%");
      expect(report.html.toString()).not.toContain("Infinity");
      expect(supplementData([entries[0], { ...entries[1], 来源: "商家估算" }]).同期变化)
        .toMatchObject([{ 变化: null }, { 变化: null }]);
      expect(
        /** 重复录入不能被默默合并。 */
        (): void => { supplementData([entries[0], entries[0]]); },
      ).toThrow("同一期");
    } finally {
      db.close();
    }
  },
);

it("工作簿打包异常时保留 HTML 并标明缺件，取消时不交付部分文件",
  /** 只注入外部打包异常，验证报告事务能区分无明细、缺件和取消。 */
  async (): Promise<void> => {
    const item = source("get_store_overview", { 门店: [{ 门店: "示例门店", 业态: "餐饮" }] });
    const input = { title, sections: [{ resultId: item.id }] };
    const controller = new AbortController();
    const log = vi.spyOn(console, "error").mockImplementation(
      /** 记录诊断参数以核对不泄露文件内容。 */
      (): void => {},
    );
    vi.spyOn(workbook, "reportWorkbook").mockRejectedValueOnce(new Error("不应回传的原始内容"))
      .mockImplementationOnce(
        /** 模拟打包尚在执行时取消本轮。 */
        async (): Promise<Buffer> => { controller.abort(); throw new Error("中断"); },
      );
    const result = await generateReport(input, [item], signal);
    expect(result.html.toString()).toContain("示例门店");
    expect(result.workbook).toBeUndefined();
    expect(result.workbookMissing).toBe(true);
    expect(JSON.stringify(log.mock.calls)).not.toContain("不应回传的原始内容");
    await expect(generateReport(input, [item], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  },
);

const executablePath = process.env.B1_REPORT_CHROMIUM || chromium.executablePath();
it.skipIf(!existsSync(executablePath))("真实 CSV → 同期计算 → HTML、PDF、Word、Excel 的中文与图表一致",
  /** 按安装路径启用沙箱，反查 PDF 字符、Word 图像及可编辑表格、Excel 可运算数值。 */
  async (): Promise<void> => {
    vi.stubEnv("B1_REPORT_CHROMIUM", executablePath);
    try {
      const result = await bookings();
      const input: ReportInput = { title, sections: [{ resultId: result.id, chart: "bar", note: "核对线上渠道。" }] };
      const sources = [result];
      for (const name of ["南区", "北区", "东区", "西区", "中心", "商街末店"]) {
        const record = source("get_store_overview", { 门店: [{ 门店: name, 业态: "餐饮" }] });
        sources.push(record);
        input.sections.push({ resultId: record.id });
      }
      const report = await generateReport(input, sources, signal);
      const html = report.html.toString();
      expect(html).toContain("<svg");
      expect(html).not.toContain("<script");
      expect(report.summary).toContain("6/80（7.5%） → 10/100（10%），变化 +2.5 个百分点");
      expect(report.summary).not.toContain("核对线上渠道。");
      if (!report.workbook) throw new Error("未生成可用工作簿");
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(new Uint8Array(report.workbook).buffer);
      const sheet = book.getWorksheet("两期比较");
      expect(sheet?.getCell("D2").value).toBe(0.075);
      expect(sheet?.getCell("G2").value).toBe(0.1);
      expect(sheet?.getCell("H2").value).toBe(2.5);
      expect(sheet?.getCell("I3").value).toBe(4);
      expect(book.getWorksheet("门店概况-6")?.getCell("A2").value).toBe("商街末店");
      const docx = new AdmZip(await renderReport(html, "docx", signal, staticReportCsp));
      const xml = docx.readAsText("word/document.xml");
      expect(xml).toContain("取消合计");
      expect(xml).toContain("变化 +2.5 个百分点");
      expect(xml).toContain("助手建议：核对线上渠道。");
      expect(xml).toContain("商街末店");
      expect(xml).toContain("<w:tbl>");
      expect(xml).toContain("<w:drawing>");
      const pdf = await renderReport(html, "pdf", signal, staticReportCsp);
      const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const task = getDocument({ data: new Uint8Array(pdf), verbosity: 0, useWorkerFetch: false, useWasm: false });
      try {
        const document = await task.promise;
        let text = "";
        for (let i = 1; i <= document.numPages; i++) {
          const page = await document.getPage(i);
          for (const item of (await page.getTextContent()).items) if ("str" in item) text += item.str;
        }
        expect(text).toContain(title);
        expect(text.replace(/\s+/g, "")).toContain("商街末店");
        expect(text.replace(/\s+/g, "")).toContain("变化+2.5个百分点");
        // PDF 提取器可能把“手”识别成同形的康熙部首，先归一化兼容字形。
        expect(text.normalize("NFKC").replace(/\s+/g, "")).toContain("助手建议:核对线上渠道。");
      } finally { await task.destroy(); }
    } finally { vi.unstubAllEnvs(); }
  }, 55000,
);
