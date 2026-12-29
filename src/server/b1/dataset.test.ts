/**
 * B1 聊天附件表格集成回归。仅使用内存合成附件，走真实 Node 子进程、
 * ExcelJS 与本地 AVA / DuckDB，不提供模型凭证。
 */
// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { expect, it, vi } from "vitest";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { aggregateDatasetSchema, comparePeriodsSchema, parseDatasets, queryDataset, readDatasetRows } from "./dataset";

const windows = diagnosisWindows("lastWeek", new Date("2026-12-08T11:00:00Z"));
const signal = new AbortController().signal;
const datasetId = randomUUID();
const booking = {
  datasetId, periodField: "c1", groupBy: ["c2"],
  metric: { kind: "ratioOfSums", numerator: "c4", denominator: "c3" },
};

/** CSV 解析后只复用所选页的内部缓存，后续查询不再打开原文件。 */
async function csv(text: string): Promise<Buffer> {
  const [{ payload }] = await parseDatasets("明细.csv", Buffer.from(text), signal);
  if (!payload) throw new Error("样例没有可用工作表");
  return payload;
}

it("只计算指定页，按汇总分子分母计算取消率，原始增量与百分点各自可复算",
  /** 多表样例包含干扰首页、中文日历和 Excel 日期、说明页及不可信公式缓存。 */
  async (): Promise<void> => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet("干扰").addRows([["取消数"], [999]]);
    book.addWorksheet("预约").addRows([
      ["week_start", "渠道", "预约数", "取消数"],
      ["2026年11月23日", "线上", 50, 4], ["2026-11-23", "门店", 30, 2],
      [new Date("2026-11-30T00:00:00Z"), "线上", 60, 8], ["2026/11/30", "门店", 40, 2],
      ["2026-12-07", "已超窗", 1000, 500],
    ]);
    book.addWorksheet("编码说明").addRows([["说明"], ["按渠道核对"]]);
    book.addWorksheet("公式").addRows([["金额"], [{ formula: "1+2", result: 999 }]]);
    const pages = await parseDatasets("周报.xlsx", Buffer.from(await book.xlsx.writeBuffer()), signal);
    expect(pages).toMatchObject([
      { sheet: "干扰", rows: 1 }, { sheet: "预约", rows: 5, columns: 4 },
      { sheet: "编码说明", rows: 1 }, { sheet: "公式", payload: null, issue: expect.stringContaining("公式") },
    ]);
    const page = pages[1].payload;
    if (!page) throw new Error("未取得目标页");
    const description = await queryDataset("describe_dataset", { datasetId }, page, windows, signal);
    expect(description.data.columns).toMatchObject([
      { id: "c1", name: "week_start", type: "date" }, { id: "c2", name: "渠道" },
      { id: "c3", type: "number" }, { id: "c4", type: "number" },
    ]);
    expect(description.data).not.toHaveProperty("sample");
    expect(description.truncated).toBe(false);
    const sample = await queryDataset("describe_dataset", { datasetId, sampleFields: ["c2"] }, page, windows, signal);
    expect(sample.data.sample).toEqual([{ c2: "线上" }, { c2: "门店" }, { c2: "线上" }]);
    expect(sample.truncated).toBe(true);
    await expect(queryDataset("describe_dataset", { datasetId, sampleFields: ["c5"] }, page, windows, signal))
      .rejects.toMatchObject({ status: 422 });
    const result = await queryDataset("compare_periods", booking, page, windows, signal);
    expect(result).toMatchObject({
      status: "ready", truncated: false, metric: "取消数合计 ÷ 预约数合计，按渠道分组",
      data: {
        total: { previous: { numerator: 6, denominator: 80, value: 7.5 }, current: { numerator: 10, denominator: 100, value: 10 },
          change: 2.5, numeratorChange: 4, denominatorChange: 20 },
        groups: [{ group: { c2: "线上" }, numeratorChange: 4 }, { group: { c2: "门店" }, numeratorChange: 0 }],
      },
      coverage: {
        outside: 1, included: 4, granularity: "date",
        previous: { start: "2026-11-23T00:00:00.000+08:00", end: "2026-11-30T00:00:00.000+08:00" },
        current: { start: "2026-11-30T00:00:00.000+08:00", end: "2026-12-07T00:00:00.000+08:00" },
      },
    });
    expect(result.details?.[0]).toBe("总计　6/80（7.5%）→ 10/100（10%），变化 +2.5 个百分点");
    expect(result.summary).toContain("对比期2026年11月23日至2026年11月29日");
    expect(result.summary).toContain("本期2026年11月30日至2026年12月6日");
    expect(result.details).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain("999");
  }, 20000,
);

it("按状态统计须逐期按订单号去重，保留文本编号，不接受相同订单的冲突状态",
  /** 同期重复只计一次，跨期重复独立计算，带前导零的编号与纯数字编号分开。 */
  async (): Promise<void> => {
    const rows = "日期,订单号,状态\n2026-11-23,001,取消\n2026-11-23,001,取消\n2026-11-23,1,完成\n" +
      "2026-11-30,001,完成\n2026-11-30,12345678901234567890,完成\n";
    const page = await csv(rows);
    const original = await readDatasetRows(page, signal);
    expect(original[0].订单号).toBe("001");
    expect(original[4].订单号).toBe("12345678901234567890");
    const args = { datasetId, periodField: "c1", deduplicateBy: "c2", metric: { kind: "ratioOfCounts", field: "c3", match: "取消" } };
    expect(await queryDataset("compare_periods", args, page, windows, signal)).toMatchObject({
      status: "ready", coverage: { duplicates: 1 }, metric: expect.stringContaining("每期按订单号去重"),
      data: { total: { previous: { value: 50 }, current: { value: 0 }, change: -50 } },
    });
    const conflict = await csv(rows + "2026-11-30,001,取消");
    await expect(queryDataset("compare_periods", args, conflict, windows, signal)).rejects.toThrow("去重键");
  }, 20000,
);

it("明细截断仍使用全量做总计，零分母、缺值及缺期均不补零",
  /** 非数字渠道标签仅作数据，展示上限不参与数值计算。 */
  async (): Promise<void> => {
    const page = await csv("日期,渠道,预约数,取消数\n2026-11-23,SELECT 1,0,0\n2026-11-30,线上,10,2\n" +
      "2026-11-30,线下,5,1\n2026-11-30,线下,4,");
    expect(await queryDataset("compare_periods", { ...booking, limit: 1 }, page, windows, signal)).toMatchObject({
      status: "unavailable", truncated: true, coverage: { missing: 1, groupCount: 3 },
      data: { total: { previous: { value: null, denominator: 0 }, current: { numerator: 3, denominator: 15, value: 20 }, change: null },
        groups: [{ group: { c2: "SELECT 1" }, current: null, change: null }] },
    });
    expect(await queryDataset("aggregate_dataset", { datasetId, metric: booking.metric, groupBy: ["c2"], limit: 1 }, page, windows, signal))
      .toMatchObject({ status: "partial", data: { total: { value: 20 }, groups: [{ value: null }] } });
  }, 20000,
);

it("日粒度拒绝按小时折算，时刻按北京时间左闭右开纳入，零值计入平均数",
  /** 相同查询分别用于日粒度和时刻，验证实际覆盖窗口和输入单位可回看。 */
  async (): Promise<void> => {
    const args = { datasetId, periodField: "c1", metric: { kind: "average", field: "c2" },
      window: { start: "2026-12-01T08:00:00+08:00", end: "2026-12-01T09:00:00+08:00" } };
    const dates = await csv("日期,金额（元）\n2026年12月1日,123");
    expect(await queryDataset("aggregate_dataset", args, dates, windows, signal)).toMatchObject({
      status: "unavailable", coverage: { current: null, included: 0 }, data: { total: null },
    });
    const times = await csv("时刻,金额（元）\n2026-12-01T00:00:00Z,0\n2026-12-01 08:45,3\n2026-12-01T09:00:00+08:00,99");
    const sample = await queryDataset("describe_dataset", { datasetId, sampleFields: ["c1"] }, times, windows, signal);
    expect(sample.data.sample).toEqual([{ c1: "2026-12-01T00:00:00Z" }, { c1: "2026-12-01 08:45" }, { c1: "2026-12-01T09:00:00+08:00" }]);
    expect(await queryDataset("aggregate_dataset", args, times, windows, signal)).toMatchObject({
      status: "ready", metric: "金额（元）均值", data: { total: { rows: 2, value: 1.5 } },
      coverage: { outside: 1, included: 2, current: { start: "2026-12-01T08:00:00.000+08:00", end: "2026-12-01T09:00:00.000+08:00" } },
    });
  }, 20000,
);

it("严格限定指标组合、列编号、去重口径与成对带时区的窗口",
  /** 模型参数只允许声明式选项，拒绝自带表达式、脚本、路径或未使用的指标参数。 */
  (): void => {
    const window = { start: "2026-11-30T00:00:00Z", end: "2026-12-01T00:00:00Z" };
    for (const extra of [
      { sql: "SELECT 1" }, { path: "/tmp" }, { current: window }, { groupBy: ["c1", "c1"] },
      { groupBy: ["c1", "c2", "c3"] }, { periodField: "c1; SELECT 1" },
      { metric: { kind: "ratioOfCounts", field: "c3", match: "已取消" } },
      { metric: { kind: "count", field: "c2" } }, { metric: { ...booking.metric, script: "1" } },
      { current: { ...window, start: "2026-11-30T00:00:00" }, previous: window },
    ]) expect(comparePeriodsSchema.safeParse({ ...booking, ...extra }).success).toBe(false);
    expect(aggregateDatasetSchema.safeParse({ datasetId, metric: { kind: "sum" } }).success).toBe(false);
  },
);

it("拒绝重复表头、过多数据行、未知字段及不可识别日期",
  /** 拒绝在未核实列或无效日期上构造结果，超限不允许按前几行给出统计。 */
  async (): Promise<void> => {
    await expect(csv("A,a\n1,2")).rejects.toThrow("不重复");
    await expect(csv("金额\n" + "1\n".repeat(20001))).rejects.toMatchObject({ status: 413 });
    const page = await csv("日期,状态,预约,取消\n2026-02-29,线上,5,2");
    await expect(queryDataset("compare_periods", booking, page, windows, signal)).rejects.toThrow("日期");
    await expect(queryDataset("compare_periods", { ...booking, groupBy: ["c9"] }, page, windows, signal)).rejects.toThrow("c9");
  }, 20000,
);

it("取消时中断子进程并清除原件、页缓存和本地统计临时数据",
  /** 在独立临时根目录检查取消与正常结束后的清理结果。 */
  async (): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "b1-dataset-test-"));
    vi.stubEnv("TMPDIR", dir);
    try {
      const page = await csv("编号\n1\n2");
      const args = { datasetId, metric: { kind: "count" } };
      await expect(queryDataset("aggregate_dataset", args, page, windows, AbortSignal.timeout(30)))
        .rejects.toMatchObject({ name: "TimeoutError" });
      expect(await readdir(dir)).toEqual([]);
      expect(await queryDataset("aggregate_dataset", args, page, windows, signal)).toMatchObject({ data: { total: { value: 2 } } });
      expect(await readdir(dir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20000,
);
