/**
 * B2 平台原评时间仅用于列表、过滤和导入预览。
 * 当前门店配置尚无时区，未标偏移的钟点使用北京时间，只有日期时保留自然日。
 */
import "server-only";
import { readSheet, type CellValue } from "read-excel-file/node";
import type { SheetCell } from "@/domain/b1/workbook";
import { ShopError } from "@/server/shops/http";

/** 表格和手动添加共用。明确时间转成同一时标，不编造缺失日期或钟点。 */
export function reviewTime(input: SheetCell | undefined, line?: number): string | null {
  const value = String(input ?? "").trim();
  if (!value) return null;
  if (/^\d{10}(?:\d{3})?$/u.test(value)) {
    return new Date(Number(value) * (value.length === 10 ? 1000 : 1)).toISOString();
  }
  const parts = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?)?$/iu.exec(value);
  if (parts) {
    const [, year, month, day, hour, minute, second, fraction, offset] = parts;
    const date = [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
    const check = new Date(date + "T00:00:00Z");
    if (Number.isFinite(+check) && check.toISOString().slice(0, 10) === date) {
      if (!hour) return date;
      const clock = hour.padStart(2, "0") + ":" + minute + ":" + (second ?? "00") + (fraction ?? "");
      const time = Date.parse(date + "T" + clock + (offset ?? "+08:00"));
      if (Number(hour) < 24 && Number.isFinite(time)) return new Date(time).toISOString();
    }
  }
  throw new ShopError(422, (line ? "第 " + line + " 行的" : "") + "评价时间无效，请检查后再导入。");
}

/** 仅对通过既有大小、解压和行列上限检查的工作表，恢复可能被转为 UTC 字符串的 Excel 本地钟点。 */
export async function reviewTimeColumn(
  rows: Record<string, SheetCell>[], file: FormDataEntryValue | null,
): Promise<SheetCell[]> {
  const headers = Object.keys(rows[0]);
  const column = headers.find(/** B2 读取原始时间列，在按日归一前保留钟点。 */ (key: string): boolean =>
    /^(?:(?:评价|评论)?(?:日期|时间)|发表时间|发布时间|(?:review)?date|(?:create)?time)$/iu.test(
      key.normalize("NFKC").replace(/[\s_-]+/gu, ""),
    ));
  if (!column) return [];
  const values = rows.map(/** 按共享读取器的原始行号关联。 */ (row: Record<string, SheetCell>): SheetCell => row[column]);
  if (file instanceof File && /\.xlsx$/iu.test(file.name) &&
    values.some(/** Excel 日期和文本 ISO 日期会在共享读取器中得到同样的字符串。 */ (cell: SheetCell): boolean =>
      typeof cell === "string" && cell.endsWith("Z"))) {
    const [, ...sheet] = await readSheet(Buffer.from(await file.arrayBuffer()), 1, { worker: false });
    const index = headers.indexOf(column);
    let position = 0;
    for (const row of sheet) {
      if (!row.some(/** 跳过与主读取器相同的空行。 */ (cell: CellValue | null): boolean => cell != null && String(cell).trim() !== "")) continue;
      const cell = row[index];
      // Excel 数值没有时区。只有真实文本中的 Z 表示 UTC；整日序号按日期展示。
      if (cell instanceof Date) values[position] = cell.toISOString().replace(/(?:T00:00:00\.000)?Z$/u, "");
      position++;
    }
  }
  return values;
}

/** 提取门店本地日期，供共用导入器合并同一表格中重复的原评。 */
export function reviewDay(submitted: string): string {
  return submitted.length === 10 ? submitted : new Date(Date.parse(submitted) + 8 * 3600000).toISOString().slice(0, 10);
}

/** 面向商家的导入预览显示门店当前时间口径，不对纯日期补零点。 */
export function previewTime(submitted: string | null | undefined): string {
  if (!submitted) return "按导入时间";
  if (submitted.length === 10) return submitted + "（仅有日期）";
  return new Date(Date.parse(submitted) + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
}
