/** B1 分析成果。只由受信生成器将受限标量写成静态工作簿和趋势图，不接收执行程序生成的原始文件。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";
import sharp from "sharp";
import type { z } from "zod";
import type { analysisResult } from "@/domain/b1/analysis";
import { workspaceFileLimit, workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { publish, type Run } from "./chat-store";
import { insertWorkspaceItem, workspaceStorageSchema } from "./workspace-storage";

type Table = NonNullable<z.infer<typeof analysisResult>["artifact"]>;
/** 仅由本模块生成，提交时重新核对本轮权限、大小及所有来源。 */
interface Product { title: string; mime: string; bytes: Buffer }

/** 只有短文本可以进入固定模板的文本节点，图表不能插入外部链接或任意 SVG。 */
function label(value: unknown, max = 14): string {
  return String(value ?? "").slice(0, max).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 生成单序列等距趋势图，保留负数和零。每点对应的数据表随图一同交付。 */
async function chart(name: string, rows: Table["rows"]): Promise<Buffer> {
  const values: number[] = [];
  for (const row of rows.slice(1)) {
    if (row.length !== 2 || typeof row[1] !== "number" || Math.abs(row[1]) > 1e15) throw new ShopError(422, "请提供两列趋势数据。");
    values.push(row[1]);
  }
  if (values.length < 2 || values.length > 80) throw new ShopError(422, "趋势图须包含 2 至 80 个数值。");
  const min = Math.min(0, ...values), max = Math.max(0, ...values);
  const points = [], labels = [];
  for (let i = 0; i < values.length; i++) {
    const x = 148 + (948 * i) / (values.length - 1);
    const y = 490 - 364 * (values[i] - min) / (max - min || 1);
    points.push(x + "," + y);
    labels.push('<circle fill="#205dd9" cx="' + x + '" cy="' + y + '" r="5"/>');
    if (i % Math.ceil(values.length / 7) === 0) {
      labels.push('<text x="' + x + '" y="536">' + label(rows[i + 1][0], 10) + '</text>');
    }
    if (values.length <= 8) labels.push('<text x="' + x + '" y="' + (y - 14) + '">' + values[i] + '</text>');
  }
  const grid = [];
  for (let i = 0; i <= 4; i++) {
    const y = 490 - i * 91;
    const tick = min + i * (max - min || 1) / 4;
    grid.push('<path d="M148 ' + y + ' h948" stroke="#dce4ef"/><text x="76" y="' + (y + 6) + '">' +
      Number(tick.toPrecision(5)) + '</text>');
  }
  return sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600">' +
    '<rect width="1200" height="600" fill="white"/><g font-size="18" font-family="sans-serif" text-anchor="middle" fill="#283d57">' +
    '<text x="600" y="55" font-size="28">' + label(name, 22) + ' · ' + label(rows[0][1]) + '</text>' +
    grid.join("") + '<polyline fill="none" stroke="#205dd9" stroke-width="4" points="' + points.join(" ") + '"/>' +
    labels.join("") + '</g></svg>')).png().toBuffer();
}

/** 生成过程在写事务之外完成。只赋值标量，不能执行公式、宏或外部链接。 */
export async function prepareExports({ name, rows }: Table): Promise<Product[]> {
  const book = new ExcelJS.Workbook();
  const page = book.addWorksheet("分析结果", { views: [{ state: "frozen", ySplit: 1 }] });
  page.addRows(rows);
  page.getRow(1).font = { bold: true, color: { argb: "FF204B96" } };
  for (const column of page.columns) column.width = 21;
  const files: Product[] = [];
  if (name.endsWith(".png")) files.push({ title: name, mime: workspaceMimes[".png"], bytes: await chart(name.slice(0, -4), rows) });
  files.push({ title: name.replace(/\.png$/, ".xlsx"), mime: workspaceMimes[".xlsx"], bytes: Buffer.from(await book.xlsx.writeBuffer()) });
  return files;
}

/** 固定当前会话、来源和同名版本。含临时许可的资料不能转成可下载成果。 */
export function storeExports(db: DatabaseSync, run: Run, products: Product[]): { id: string; title: string; version: number }[] {
  if (db.prepare(`SELECT 1 FROM b1_runs r WHERE id=? AND (json_extract(input,'$.images') IS NOT NULL
    OR json_extract(input,'$.location') IS NOT NULL OR json_extract(input,'$.captureText') IS NOT NULL
    OR json_extract(input,'$.replyTo') IS NOT NULL OR EXISTS(SELECT 1 FROM b1_run_computations
       WHERE run=r.id AND operation IN ('locate','area','place','walk')))`).get(run.id)) throw new ShopError(403, "本轮包含临时资料，不能导出。");
  // 首次对话可直接依据口述数字生成成果，此时尚未上传或浏览过任何资料。
  workspaceStorageSchema(db);
  const records = [];
  for (const { title, mime, bytes } of products) {
    if (!bytes.length || bytes.length > workspaceFileLimit) throw new ShopError(413, "成果文件过大。");
    const last = db.prepare(`SELECT MAX(version) n FROM b1_workspace_items
      WHERE owner=? AND shop=? AND sessionId=? AND title=? AND kind='result'`).get(run.owner, run.scope, run.session, title);
    const version = Number(last?.n ?? 0) + 1;
    const id = insertWorkspaceItem(db, run.owner, run.scope, { title, mime, bytes, version,
      sessionId: run.session, turnId: run.turn_id, origin: "b1-analysis/" + randomUUID(), kind: "result", scope: "session" });
    // 固化交付时已提供的内容及其来源闭包。仅在目录出现的标题仍受上下文授权约束。
    db.prepare(`INSERT INTO b1_analysis_sources(item,source,version)
      SELECT ?,file,version FROM b1_run_context_files WHERE run=? AND content=1
      UNION SELECT ?,s.source,s.version FROM b1_analysis_sources s
        JOIN b1_run_context_files c ON c.file=s.item WHERE c.run=? AND c.content=1`).run(id, run.id, id, run.id);
    publish(db, run, { type: "source", source: { id, fileId: id, fileName: title, version,
      generated: true, name: "分析成果", summary: "已保存至本会话的资料空间。" } });
    records.push({ id, title, version });
  }
  return records;
}
