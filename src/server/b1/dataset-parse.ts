/**
 * B1 表格解析子进程。一次展开工作簿，按页保留数据与目录，公式不执行，
 * 不接受缓存的公式结果。临时页仅以服务端序号寻址，不使用工作表名作为路径。
 */
import { writeFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import AdmZip from "adm-zip";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import type { SheetCell } from "../../domain/b1/workbook.ts";
import { workspaceFileLimit } from "../../domain/b1/workspace.ts";
import { DatasetError, datasetLimits } from "./dataset-schema.ts";

/** 工作表目录，不在目录内传递原始行。 */
interface SheetInfo {
  sheet: string;
  rows: number;
  columns: number;
  issue?: string;
}

/** 在限额内逐项解压并核对完整性。只把普通工作簿 XML 以未压缩形式交给 ExcelJS。 */
function boundedWorkbook(bytes: Buffer): ArrayBuffer {
  const zip = new AdmZip(bytes);
  if (zip.getEntryCount() > 2000) throw new DatasetError("工作簿内容项过多。", 413);
  const safe = new AdmZip();
  let size = 0;
  for (const entry of zip.getEntries()) {
    const name = entry.entryName;
    size += entry.header.size;
    if (size > 48 * 1024 * 1024) throw new DatasetError("工作簿展开后超过 48 MiB。", 413);
    if (entry.isDirectory || !/\.(xml|rels)$/i.test(name)) continue;
    if (entry.header.encrypted || name.startsWith("/") || name.includes("\\") || name.split("/").includes("..") || safe.getEntry(name)) {
      throw new DatasetError("工作簿包含无法核实的内容项。");
    }
    // 锁定版 adm-zip 按目录声明大小限制解压输出，另核对实际长度和中央目录 CRC。
    const content = entry.getData();
    if (content.length !== entry.header.size || crc32(content) !== entry.header.crc || content.includes("<!DOCTYPE")) {
      throw new DatasetError("工作簿包含不支持的 XML 内容。");
    }
    safe.addFile(name, content).header.method = 0;
  }
  return new Uint8Array(safe.toBuffer()).buffer;
}

/** 日期单元格按 Excel 的本地日历值保存，避免把北京时间零点误移到上午八点。 */
function valueOf(cell: ExcelJS.Cell): SheetCell {
  const value = cell.value;
  if (cell.isMerged) throw new DatasetError("存在合并单元格，请先整理为逐行记录。");
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const iso = value.toISOString();
    // Excel 数值零点既可能是日期，也可能是精确到秒的时间戳。忽略引号、转义字符和地区标记中的字面量。
    const format = (cell.numFmt ?? "").replace(/"[^"]*"|\\.|[_*].|\[(?![hms]+\])[^\]]*\]/gi, "");
    const hasClock = /[hs]|\[m+\]|am\/pm/i.test(format);
    return !hasClock && iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, -1) + "+08:00";
  }
  if (typeof value === "object") {
    if ("richText" in value || "hyperlink" in value) return cell.text;
    throw new DatasetError("含公式或错误单元格，请核对后另存为值。");
  }
  if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
    throw new DatasetError("数值超出安全精度，长编号请保存为文本。");
  }
  return value;
}

/** 读取一页的有界矩形，保留空列位置，避免空值改变列索引。 */
function* excelRows(sheet: ExcelJS.Worksheet): Generator<SheetCell[]> {
  const columns = sheet.columnCount;
  if (sheet.rowCount > datasetLimits.rows + 1 || columns > datasetLimits.columns) {
    throw new DatasetError("每张表支持最多 20000 行数据和 64 列。", 413);
  }
  for (let i = 1; i <= sheet.rowCount; i++) {
    const row = sheet.getRow(i), cells = [];
    for (let j = 1; j <= columns; j++) cells.push(valueOf(row.getCell(j)));
    yield cells;
  }
}

/** 解析全部可用页并限制全簿大小。错误页可在目录中说明原因，超限则整份拒绝，绝不截取开头代算。 */
export async function parseSheets(bytes: Buffer, format: "csv" | "xlsx"): Promise<SheetInfo[]> {
  const sheets: SheetInfo[] = [];
  let cells = 0, total = 0;

  /** 验证唯一表头和矩形数据，将当前页保存为带表头的逐行缓存。 */
  async function append(sheet: string, source: Iterable<SheetCell[]>): Promise<void> {
    const names: string[] = [], lines: string[] = [];
    let rows = 0;
    try {
      for (const row of source) {
        cells += row.length;
        if (cells > datasetLimits.cells) throw new DatasetError("表格超过 30 万个单元格。", 413);
        if (!names.length) {
          const unique = new Set<string>();
          for (const cell of row) {
            const name = String(cell ?? "").trim();
            if (!name || name.length > 100 || unique.has(name.toLowerCase())) {
              throw new DatasetError("首行须填写不重复的列名，每列最多 100 字。");
            }
            names.push(name);
            unique.add(name.toLowerCase());
          }
          lines.push(JSON.stringify(names) + "\n");
          continue;
        }
        if (row.length !== names.length) throw new DatasetError("数据列数与表头不一致。");
        const values: SheetCell[] = [];
        let present = false;
        for (const cell of row) {
          const value = typeof cell === "string" ? cell.trim() || null : cell;
          if (typeof value === "string" && value.length > 32768) throw new DatasetError("单元格内容过长。", 413);
          if (value !== null) present = true;
          values.push(value);
        }
        if (!present) continue;
        rows++;
        const line = JSON.stringify(values) + "\n";
        total += Buffer.byteLength(line);
        if (total > workspaceFileLimit) throw new DatasetError("解析后的表格超过资料容量上限，请拆分上传。", 413);
        lines.push(line);
      }
      if (!rows) throw new DatasetError("没有可统计的数据行。");
      total += Buffer.byteLength(lines[0]);
      if (total > workspaceFileLimit) throw new DatasetError("解析后的表格超过资料容量上限，请拆分上传。", 413);
      await writeFile("page-" + sheets.length, lines.join(""));
      sheets.push({ sheet, rows, columns: names.length });
    } catch (error) {
      if (!(error instanceof DatasetError) || error.status === 413 || format === "csv") throw error;
      sheets.push({ sheet, rows: 0, columns: 0, issue: error.message });
    }
  }

  if (format === "csv") {
    const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    const table = parse(text, {
      bom: true, skip_empty_lines: true, max_record_size: 131072,
      /** 解析时即限制行列，避免先展开超大表格或截断后按完整表处理。 */
      on_record(row: string[], info: { records: number }): string[] {
        if (row.length > datasetLimits.columns || info.records > datasetLimits.rows + 1) {
          throw new DatasetError("每张表支持最多 20000 行数据和 64 列。", 413);
        }
        return row;
      },
    });
    await append("CSV", table);
  } else {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(boundedWorkbook(bytes), { ignoreNodes: ["dataValidations", "drawing", "picture"] });
    if (book.worksheets.length > datasetLimits.sheets) throw new DatasetError("工作簿超过 32 张表。", 413);
    for (const sheet of book.worksheets) await append(sheet.name, excelRows(sheet));
  }
  if (!sheets.length) throw new DatasetError("工作簿中没有工作表。");
  return sheets;
}
