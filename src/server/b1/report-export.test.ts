// @vitest-environment node
/** 跨轮产物和有引号的经营 CSV 必须保持归属、单位、零值及缺失信息。 */
import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { safeArtifactPath, selectReport } from "./report-files";
import { isNativeWorkbook, reportWorkbook } from "./report-workbook";

it("按本轮最终引用优先选择，事实追问不会继承上一轮报告", () => {
  const files = [{path: "经营周报_v1.html", chat_id: "a"}, {path: "经营周报_v2.html", chat_id: "a"},
    {path: "report_data/过程.csv", chat_id: "a"}, {path: "data/processed/收银对照.csv", chat_id: "a"},
    {path: "其他报告.html", chat_id: "b"}, {path: "result.yaml", chat_id: "c"}];
  const chosen = selectReport(files, "a", ["经营周报_v2.html", "其他报告.html", "data/processed/收银对照.csv"]);
  expect(chosen?.html?.path).toBe("经营周报_v2.html");
  expect(chosen?.data.map(f => f.path)).toEqual(["data/processed/收银对照.csv"]);
  expect(selectReport(files, "c", ["其他报告.html"])).toBeNull();
  expect(safeArtifactPath("../其他门店.csv")).toBe(false);
});

it("Excel 数字与百分比可运算，空值、编号、换行、引号和逗号保真", async () => {
  const csv = Buffer.from('\uFEFF门店编号,金额,变动率,备注\r\n0012,0,-20.00%,"堂食,含""退款""\n复核"\r\n0013,,,=待确认');
  const data = await reportWorkbook([{path: "report_data/同期.csv", csv}]);
  expect(isNativeWorkbook(csv)).toBe(false);
  expect(isNativeWorkbook(data)).toBe(true);
  const opened = new ExcelJS.Workbook();
  await opened.xlsx.load(data as unknown as Parameters<typeof opened.xlsx.load>[0]);
  const sheet = opened.worksheets[0];
  expect(sheet.name).toBe("同期");
  expect(sheet.getCell("A2").value).toBe("0012");
  expect(sheet.getCell("B2").value).toBe(0);
  expect(sheet.getCell("C2").value).toBe(-0.2);
  expect(sheet.getCell("C2").numFmt).toBe("0.00%");
  expect(sheet.getCell("D2").value).toBe('堂食,含"退款"\n复核');
  expect(sheet.getCell("B3").value).toBe(null);
  expect(sheet.getCell("D3").type).toBe(ExcelJS.ValueType.String);
});

it("原生经营备注的裸引号保留原文，同时保留合法的内嵌逗号和多行字段", async () => {
  const csv = Buffer.from('指标,数值,说明\r\n已完成订单数,800,单位为"单"，不可换算桌数\r\n成交额,38400,"堂食,含""退款""\n已复核"');
  const data = await reportWorkbook([{path: "门店经营明细.csv", csv}]);
  const opened = new ExcelJS.Workbook();
  await opened.xlsx.load(data as unknown as Parameters<typeof opened.xlsx.load>[0]);
  const sheet = opened.worksheets[0];
  expect(sheet.rowCount).toBe(3);
  expect(sheet.columnCount).toBe(3);
  expect(sheet.getCell("C2").value).toBe('单位为"单"，不可换算桌数');
  expect(sheet.getCell("B3").value).toBe(38400);
  expect(sheet.getCell("C3").value).toBe('堂食,含"退款"\n已复核');

  const ambiguous = Buffer.from('指标,说明\n订单,单位为"单",多出一栏');
  await expect(reportWorkbook([{path: "明细.csv", csv: ambiguous}])).rejects.toThrow("存在歧义");
});
