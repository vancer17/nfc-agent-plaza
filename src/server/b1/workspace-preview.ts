/** B1 资料原件只读预览。报告按版本隔离，Office 文件只显示受限的纯文本和单元格。 */
import { parse } from "csv-parse/sync";
import { extractDocument } from "./document-text";
import { parseDatasets } from "./dataset";
import { decodeMaterial } from "./dataset-encoding";
import { isWorkspaceTable, type WorkspaceItem } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { imageMimeFromBytes } from "./image-mime";
import { reportCsp, responsiveReport, staticReportCsp } from "./report-render";

/** 将文件内容安全地写入本地预览文档的文本节点。 */
const escape = (v: unknown): string => String(v ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");

/** 资料正文仅允许本地静态样式，禁止脚本和网络。 */
function document(title: string, content: string): Response {
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(title)+'</title><style>body{font:15px/1.55 system-ui,sans-serif;color:#20344b;background:white;margin:16px}table{border-collapse:collapse}td{border:1px solid #d5dde6;white-space:pre-wrap;min-width:4em;padding:5px 8px}h2{font-size:16px}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>'+content+'</html>',{headers:{"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":"sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'","Referrer-Policy":"no-referrer"}});
}

/** CSV 和工作簿共用有限列数的文本表格。 */
function table(rows: unknown[][]): string {
  let html = "<table>";
  for (const row of rows) {
    html += "<tr>";
    for (const cell of row.slice(0, 40)) html += "<td>" + escape(cell) + "</td>";
    html += "</tr>";
  }
  return html + "</table>";
}

/** 用当前版本的实际类型生成隔离预览，仅历史共享报告允许本地内联图表脚本。 */
export async function previewWorkspace(item: WorkspaceItem, bytes: Buffer, legacy: boolean): Promise<Response> {
  const headers={"Content-Type":item.mime,"X-Content-Type-Options":"nosniff","Content-Security-Policy":"sandbox; default-src 'none'; frame-ancestors 'self'","Referrer-Policy":"no-referrer"};
  if (item.mime === "text/html" && item.kind === "result") {
    const html = bytes.toString("utf8");
    return new Response(legacy ? responsiveReport(html) : html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": legacy ? reportCsp : staticReportCsp } });
  }
  if(item.mime.startsWith("image/"))return new Response(new Uint8Array(bytes),{headers:{...headers,"Content-Type":imageMimeFromBytes(bytes)}});
  if(item.mime==="application/pdf")return new Response(new Uint8Array(bytes),{headers});
  try {
    if(item.mime==="text/csv"){
      const rows: string[][] = parse(decodeMaterial(bytes), { bom: true, relax_column_count: true, skip_empty_lines: true, to: 31, max_record_size: 131072 });
      return document(item.title,'<p>预览前 31 行、前 40 列</p>'+table(rows));
    }
    const signal = AbortSignal.timeout(25000);
    if (isWorkspaceTable(item.mime)) {
      const sheets = await parseDatasets(item.title, bytes, signal, true);
      const blocks: string[] = [];
      for (const page of sheets.slice(0, 20)) {
        const rows: unknown[][] = [];
        if (page.payload) {
          for (const row of page.payload.toString().trimEnd().split("\n")) rows.push(JSON.parse(row));
        }
        blocks.push("<h2>" + escape(page.sheet) + "</h2>" + (page.issue ? escape(page.issue) : table(rows)));
      }
      return document(item.title, "<p>预览前 20 张工作表，每表前 31 行、40 列</p>" + blocks.join(""));
    }
    if (/\.(docx?|pptx?)$/i.test(item.title)) {
      const { text, limitations, truncated } = await extractDocument(item.mime, bytes, signal);
      if (truncated) limitations.push("仅预览部分文字，请下载原件查看。");
      return document(item.title, "<pre>" + escape(text) + "</pre><p>" + escape(limitations.join(" ")) + "</p>");
    }
    if(item.mime.startsWith("text/")||item.mime==="application/json")
      return new Response(decodeMaterial(bytes),{headers:{...headers,"Content-Type":"text/plain; charset=utf-8"}});
    throw new ShopError(415,"此格式请下载原件查看。");
  }catch(error){
    if(error instanceof ShopError) throw error;
    throw new ShopError(422,"原件已保存，但无法生成预览，请下载后查看。");
  }
}
