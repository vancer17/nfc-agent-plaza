/** 将报告的真实 CSV 明细写为可筛选、可核算的 Excel，保留编号、日期和缺失值的原始语义。 */
import { basename } from "node:path/posix";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import AdmZip from "adm-zip";
import { ShopError } from "@/server/shops/http";

const identifier = /(?:编号|编码|单号|订单号|手机号|邮编|代码|(^|[_\s])id($|[_\s])|_id$|code$|phone|日期|时间|date|time|period|期间|周期)/i;
function cellValue(raw: string, header: string): string | number | null {
  if (raw === "") return null;
  if (!identifier.test(header) && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) &&
      raw.replace(/[-.]/g, "").length <= 15) return Number(raw);
  return raw; // ExcelJS 的字符串单元格不会把店主输入的等号解释为公式。
}

/** 某些模型会仅更改文件扩展名；核对标准 OOXML 容器后再交给 Excel。 */
export function isNativeWorkbook(bytes: Buffer): boolean {
  try {
    const zip = new AdmZip(bytes);
    return Boolean(zip.getEntry("[Content_Types].xml") && zip.getEntry("xl/workbook.xml") &&
      zip.getEntries().some(item => /^xl\/worksheets\/[^/]+\.xml$/.test(item.entryName)));
  } catch { return false; }
}

export async function reportWorkbook(sources: {path: string; csv: Buffer}[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "B1 经营诊断";
  for (const { path, csv } of sources) {
    let records: string[][];
    try {
      records = parse(csv, { bom: true, skip_empty_lines: true, relax_column_count: true });
    } catch (error) {
      // 原生报告有时在普通说明中写入半角引号（如 单位为"单"）。仅此种错误可按原文恢复，
      // 并要求每条记录与表头等宽，避免把含歧义的逗号移到错误的指标列。
      if (!(error && typeof error === "object" && "code" in error && error.code === "INVALID_OPENING_QUOTE")) {
        throw new ShopError(422, "经营明细文件无法按 CSV 读取。");
      }
      try { records = parse(csv, { bom: true, skip_empty_lines: true, relax_quotes: true }); }
      catch { throw new ShopError(422, "经营明细中的引号或列数存在歧义，无法转为 Excel。"); }
    }
    if (!records.length) continue;
    const base = (basename(path).replace(/\.csv$/i, "").replace(/[\\/?*\[\]:']/g, " ").trim() || "明细").slice(0, 31);
    let name = base;
    for (let n = 2; workbook.worksheets.some(s => s.name.toLowerCase() === name.toLowerCase()); n++) {
      const suffix = "-" + n;
      name = base.slice(0, 31 - suffix.length) + suffix;
    }
    if (records.length > 1048576 || records.some(row => row.length > 16384 || row.some(cell => cell.length > 32767))) {
      throw new ShopError(422, "明细超过 Excel 单表或单元格容量，请使用原始 CSV。");
    }
    const sheet = workbook.addWorksheet(name, { views: [{state: "frozen", ySplit: 1}] });
    const widths: number[] = [];
    const header = records[0];
    records.forEach((columns, index) => {
      const row = sheet.addRow(index ? columns.map((value, k) => cellValue(value, header[k] || "")) : columns);
      columns.forEach((value, k) => {
        if (index > 0 && !identifier.test(header[k] || "") && /^-?(?:0|[1-9]\d*)(?:\.(\d{1,8}))?%$/.test(value)) {
          const precision = value.match(/\.(\d+)%$/)?.[1].length || 0;
          const cell = row.getCell(k + 1);
          cell.value = Number(value.slice(0, -1)) / 100;
          cell.numFmt = "0" + (precision ? "." + "0".repeat(precision) : "") + "%";
        }
        widths[k] = Math.max(widths[k] || 10, Math.min(55, value.replace(/[^\u0000-\u00ff]/gu, "xx").length + 3));
      });
    });
    sheet.getRow(1).eachCell(cell => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF234873" } };
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    });
    widths.forEach((width, k) => { sheet.getColumn(k + 1).width = width; });
    if (header.length) sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: header.length } };
  }
  if (!workbook.worksheets.length) throw new ShopError(422, "这次报告没有可导出的明细行。");
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
