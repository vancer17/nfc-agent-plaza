/**
 * B1 报告的 Excel 导出。新报告直接写入程序计算的数值及文本，旧报告仅在没有原生工作簿时读取已归档 CSV。
 * 两个入口共用工作表版式，不解释单元格公式或链接。
 */
import { basename } from "node:path/posix";
import { setImmediate } from "node:timers/promises";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import AdmZip from "adm-zip";
import { ShopError } from "@/server/shops/http";

/** 百分比保留百分数原值，写入 Excel 时转为可运算的小数。空值不写零。 */
export type ReportCell = string | number | null | { percent: number; precision?: number };
/** HTML 和工作簿共用经过核实的行列。分组值即使以等号开头也只按字符串写入。 */
export interface ReportTable {
  title: string;
  headers: string[];
  rows: ReportCell[][];
}

const identifier = /(?:编号|编码|单号|订单号|手机号|邮编|代码|(^|[_\s])id($|[_\s])|_id$|code$|phone|日期|时间|date|time|period|期间|周期)/i;

/** 仅对缺少类型的历史 CSV 恢复常规数值，保留日期、长编号和前导零。 */
function cellValue(raw: string, header: string): ReportCell {
  if (raw === "") return null;
  if (identifier.test(header) || raw.replace(/[-.%]/g, "").length > 15) return raw;
  const percent = /^-?(?:0|[1-9]\d*)(?:\.(\d{1,8}))?%$/.exec(raw);
  if (percent) return { percent: Number(raw.slice(0, -1)), precision: percent[1]?.length ?? 0 };
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
}

/** 核对标准 OOXML 容器，防止将只有文件扩展名的伪工作簿交付给经营者。 */
export function isNativeWorkbook(bytes: Buffer): boolean {
  try {
    const zip = new AdmZip(bytes);
    return Boolean(zip.getEntry("[Content_Types].xml") && zip.getEntry("xl/workbook.xml") &&
      zip.getEntries().some(
        /** 只检查工作表目录，不在请求线程展开任何 XML。 */
        (item: AdmZip.IZipEntry): boolean => /^xl\/worksheets\/[^/]+\.xml$/.test(item.entryName),
      ));
  } catch { return false; }
}

/** 已归档的历史 CSV 可能含裸引号。仅对该错误放宽引号规则，列数有歧义时拒绝。 */
function legacyTable(path: string, csv: Buffer): ReportTable | null {
  let records: string[][];
  try {
    records = parse(csv, { bom: true, skip_empty_lines: true });
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "INVALID_OPENING_QUOTE")) {
      throw new ShopError(422, "经营明细文件无法按 CSV 读取。");
    }
    try { records = parse(csv, { bom: true, skip_empty_lines: true, relax_quotes: true }); }
    catch { throw new ShopError(422, "经营明细中的引号或列数存在歧义，无法转为 Excel。"); }
  }
  const [headers, ...data] = records;
  if (!data.length) return null;
  const rows: ReportCell[][] = [];
  for (const record of data) {
    const cells = [];
    for (const [i, raw] of record.entries()) cells.push(cellValue(raw, headers[i]));
    rows.push(cells);
  }
  return { title: basename(path).replace(/\.csv$/i, ""), headers, rows };
}

/** 生成可筛选工作簿，逐表消除标题冲突，拒绝超限、缺列、空明细等不完整交付。 */
export async function reportWorkbook(
  sources: readonly (ReportTable | { path: string; csv: Buffer })[], signal?: AbortSignal,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "B1 经营诊断";
  // 正式创建时间由资料库登记。将 OOXML 及 ZIP 时间固定在 ZIP 纪元，便于缺件修复时按字节核对。
  workbook.created = workbook.modified = new Date("1980-01-01T00:00:00.000Z");
  const names = new Set<string>();
  // 同口径可能有许多独立结果。保留每个基础名称的下一个后缀，避免逐表从头查重。
  const suffixes = new Map<string, number>();
  for (const source of sources) {
    signal?.throwIfAborted();
    const table = "csv" in source ? legacyTable(source.path, source.csv) : source;
    if (!table?.rows.length) continue;
    const { title, headers, rows } = table;
    if (!headers.length || rows.length >= 1048576 || headers.length > 16384) throw new ShopError(422, "经营明细超出 Excel 单表容量。");
    const base = (title.replace(/[\\/?*\[\]:']/g, " ").trim() || "明细").slice(0, 31);
    const key = base.toLowerCase();
    let name = base, next = suffixes.get(key) ?? 2;
    while (names.has(name.toLowerCase())) {
      const suffix = "-" + next++;
      name = base.slice(0, 31 - suffix.length) + suffix;
    }
    suffixes.set(key, next);
    names.add(name.toLowerCase());
    const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    const widths: number[] = [];
    for (const columns of [headers, ...rows]) {
      if (columns.length !== headers.length) throw new ShopError(422, "明细与已核对的表头不符。");
      const row = sheet.addRow([]);
      for (const [i, value] of columns.entries()) {
        if (value === null) continue;
        const cell = row.getCell(i + 1);
        if (typeof value === "object") {
          const digits = value.precision;
          cell.value = value.percent / 100;
          cell.numFmt = digits === undefined ? "0.00##%" : "0" + (digits ? "." + "0".repeat(digits) : "") + "%";
        } else {
          if (typeof value === "string" && value.length > 32767) throw new ShopError(422, "明细超过 Excel 单元格容量。");
          cell.value = value;
        }
        widths[i] = Math.max(widths[i] || 12, Math.min(55, cell.text.replace(/[^\u0000-\u00ff]/gu, "xx").length + 3));
      }
    }
    for (const [i, width] of widths.entries()) {
      const cell = sheet.getCell(1, i + 1);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF234873" } };
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      sheet.getColumn(i + 1).width = width;
    }
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };
    // 数据表之间释放事件循环，让取消和租约回收能在打包前生效。
    await setImmediate(undefined, { signal });
  }
  if (!workbook.worksheets.length) throw new ShopError(422, "这次报告没有可导出的明细行。");
  signal?.throwIfAborted();
  const zip = new AdmZip(Buffer.from(await workbook.xlsx.writeBuffer()));
  for (const entry of zip.getEntries()) entry.header.time = new Date(1980, 0, 1);
  signal?.throwIfAborted();
  return zip.toBuffer();
}
