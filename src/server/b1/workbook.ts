/** 门店私有报表的受限读取。解析首张工作表或 UTF-8 CSV，原件不会写入门店资料。 */
import "server-only";
import AdmZip from "adm-zip";
import { parse } from "csv-parse/sync";
import { readSheet } from "read-excel-file/node";
import type { SheetCell } from "@/domain/b1/workbook";
import { boundedBody } from "@/server/request";
import { ShopError } from "@/server/shops/http";

export type ImportKind = "staffing" | "cash";
const limit = 1024 * 1024;
const headings = {
  staffing: ["完成订单", "实际工时"],
  cash: ["销售收款", "退款", "其他流入", "其他付款"],
} as const;

export function template(kind: ImportKind) {
  const values = kind === "staffing" ? ["160,40", "180,36"] : ["10000,200,0,6000", "12000,300,0,7200"];
  return "\uFEFF周期,统计范围," + headings[kind].join(",") + "\r\n上期,示例时段," + values[0] +
    "\r\n本期,示例时段," + values[1] + "\r\n";
}

export async function uploadedForm(request: Request, maxBytes = limit + 32768) {
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data;")) {
    throw new ShopError(400, "请选择 CSV 或 Excel 工作表。");
  }
  const body = await boundedBody(request, maxBytes);
  try {
    return await new Response(new Uint8Array(body), {headers:{"content-type": request.headers.get("content-type")!}}).formData();
  } catch {
    throw new ShopError(400, "无法读取上传的表单，请重选文件。");
  }
}

export async function readWorkbook(file: FormDataEntryValue | null, preserveText = false) {
  if (!(file instanceof File) || file.size === 0 || file.size > limit) {
    throw new ShopError(422, "请选择 1 MB 以内的非空 CSV 或 XLSX 文件。");
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  let sheet: (SheetCell | Date)[][];
  try {
    if (/\.xlsx$/i.test(file.name)) {
      const entries = new AdmZip(bytes).getEntries();
      const inflated = entries.reduce((sum, entry) => sum + entry.header.size, 0);
      if (entries.length > 1000 || inflated > 12 * limit) throw new ShopError(413, "工作簿展开后过大，请只导出需要的工作表。");
      sheet = await readSheet(bytes, 1, { worker: false });
    } else if (/\.csv$/i.test(file.name)) {
      const utf8 = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      sheet = parse(utf8, { bom: true, trim: true, skip_empty_lines: true, max_record_size: 32768, to: 5002 });
    } else throw new ShopError(422, "支持 .csv 和 .xlsx 格式。");
  } catch (error) {
    if (error instanceof ShopError) throw error;
    throw new ShopError(422, "工作表无法解析。CSV 请使用 UTF-8 编码，Excel 请使用 .xlsx。");
  }
  const [first, ...body] = sheet;
  if (!first?.length || first.length > 64 || !body.length || body.length > 5000) {
    throw new ShopError(422, "首行须为列名，每张表支持 1–5000 行数据、最多 64 列。");
  }
  const headers = Array.from(first, value => String(value ?? "").trim());
  if (headers.some(h => !h || h.length > 100) || new Set(headers.map(h => h.toLowerCase())).size !== headers.length) {
    throw new ShopError(422, "请为每一列填写唯一的列名。");
  }
  const rows = body.filter(row => row.some(cell => cell != null && String(cell).trim() !== "")).map(row => {
    if (row.length > headers.length) throw new ShopError(422, "工作表中存在超出表头的数据列。");
    return Object.fromEntries(headers.map((h, index) => {
      const cell = row[index];
      if (cell instanceof Date) return [h, cell.toISOString()];
      if (typeof cell !== "string") return [h, cell ?? null];
      const value = cell.trim();
      // 保留带前导零的编号和超过浮点有效精度的文本数字。
      if (!preserveText && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/\D/g,"").length <= 14) return [h, Number(value)];
      return [h, value || null];
    })) as Record<string, SheetCell>;
  });
  if (!rows.length) throw new ShopError(422, "工作表只有表头，请添加至少一行经营数据。");
  return rows;
}

/** 导入只预填编辑框，经营者确认后由诊断接口按版本保存。 */
export function asComparison(kind: ImportKind, rows: Record<string, SheetCell>[]) {
  const periods = ["上期","本期"].map(p => rows.find(row => row["周期"] === p));
  if (rows.length !== 2 || !periods[0] || !periods[1]) throw new ShopError(422, "请按模板填写上期和本期各一行。");
  const [before, after] = periods as [Record<string, SheetCell>,Record<string, SheetCell>];
  if (String(before["统计范围"] ?? "") !== String(after["统计范围"] ?? "")) {
    throw new ShopError(422, "两个周期须使用相同统计范围，例如均为午市。");
  }
  const values = (row: Record<string, SheetCell>) => headings[kind].map((h, i) => {
    const value = row[h];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (kind === "staffing" && i === 0 && !Number.isInteger(value))) {
      throw new ShopError(422, "请核对模板中的「" + h + "」。");
    }
    return value;
  });
  return {previous: values(before), current: values(after), scope: String(after["统计范围"] ?? "").slice(0, 120)};
}
