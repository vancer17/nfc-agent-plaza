/** 商户的单轮报告与按需导出。每个格式使用同一份登记产物以及相同的门店、会话和轮次授权。 */
import { shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { boundedReportFile, downloadName, listReportFiles, ownedArtifactPrefix, safeArtifactPath, selectReport } from "@/server/b1/report-files";
import { imageMimeFromBytes } from "@/server/b1/image-mime";
import { archivedReport } from "@/server/b1/workspace-artifacts";
import { renderReport, reportCsp, responsiveReport } from "@/server/b1/report-render";
import { isNativeWorkbook, reportWorkbook } from "@/server/b1/report-workbook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function attachment(data: Buffer, mime: string, filename: string) {
  return new Response(new Uint8Array(data), {headers: {"Content-Type": mime, "Content-Disposition": downloadName(filename),
    "Content-Security-Policy": "sandbox", "Referrer-Policy": "no-referrer"}});
}

export function GET(request: Request, context: {params: Promise<{id: string}>}) {
  return shopEndpoint(async () => {
    const {id: shop} = await context.params;
    const { owner } = shopIdentity(request, "diagnosis.view", shop);
    const query = new URL(request.url).searchParams;
    const sessionId = query.get("sessionId") || "";
    const turn = query.get("turnId") || "";
    if (!/^[\w-]{1,160}$/.test(turn)) throw new ShopError(400, "分析轮次无效。");
    const saved = archivedReport(owner,shop,sessionId,turn);
    const prefix = saved ? "" : ownedArtifactPrefix(owner,shop,sessionId);
    const files = saved?.files ?? await listReportFiles(prefix,request.signal);
    const read = async(file:typeof files[number],limit?:number) => saved ? saved.read(file,limit) : boundedReportFile(prefix,file,request.signal,limit);
    const format = query.get("format") || "meta";
    if (format === "image") {
      const path = query.get("path");
      const file = files.find(f => f.chat_id === turn && safeArtifactPath(path) && f.path === path && /\.(png|jpe?g|webp)$/i.test(path));
      if (!file) throw new ShopError(404, "本轮没有这张图。");
      const bytes = await read(file);
      const mime=imageMimeFromBytes(bytes);
      return new Response(new Uint8Array(bytes), {headers: {"Content-Type": mime, "Content-Security-Policy": "sandbox"}});
    }
    const report = selectReport(files, turn, query.getAll("ref").filter(safeArtifactPath));
    if (format === "meta") {
      if (!report) return Response.json({report:null});
      const primary=report.html??report.nativeWorkbook!;
      const workbook=saved?.files.find(file=>file.path===report.nativeWorkbook?.path);
      const workbookPreview=workbook?"/api/merchant/shops/"+encodeURIComponent(shop)+"/diagnosis/workspace?"+
        new URLSearchParams({id:workbook.id,sessionId,format:"preview",...(workbook.via?{via:workbook.via}:{})}):undefined;
      return Response.json({report:{title:report.title,fileName:primary.path.split("/").at(-1),html:Boolean(report.html),
        excel:Boolean(report.nativeWorkbook||report.data.length),workbookPreview,
        paths:[report.html?.path,report.nativeWorkbook?.path].filter(Boolean)}});
    }
    if (!report) throw new ShopError(404, "本轮没有可下载的经营报告。");
    if (format === "xlsx") {
      let bytes: Buffer | undefined;
      if (report.nativeWorkbook) {
        const native = await read(report.nativeWorkbook);
        if (isNativeWorkbook(native)) bytes = native;
        else if (!report.data.length) throw new ShopError(422, "已登记的工作表格式无效，无法导出 Excel。");
      }
      if (!bytes && report.data.length) {
        const sources = [];
        let remaining = 24 * 1024 * 1024;
        for (const file of report.data) {
          const csv = await read(file, remaining);
          remaining -= csv.length;
          sources.push({path: file.path, csv});
        }
        bytes = await reportWorkbook(sources);
      }
      if (!bytes) throw new ShopError(404, "本轮报告没有可核对的工作表。");
      return attachment(bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", report.title + "·经营明细.xlsx");
    }
    if (!["html", "pdf", "docx"].includes(format) || !report.html) throw new ShopError(404, "没有这种格式的报告。");
    const html = responsiveReport((await read(report.html)).toString("utf8"));
    if (format === "html") return new Response(html, {headers: {"Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": reportCsp, "Referrer-Policy": "no-referrer", "Content-Disposition": "inline",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()"}});
    if (format !== "pdf" && format !== "docx") throw new ShopError(400, "请选择支持的导出格式。");
    const bytes = await renderReport(html, format, request.signal);
    return attachment(bytes, format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      report.title + "." + format);
  });
}
