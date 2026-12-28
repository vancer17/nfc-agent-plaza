/** 商户的单轮报告与按需导出。每个格式使用同一份登记产物以及相同的门店、会话和轮次授权。 */
import { shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { boundedReportFile, downloadName, listReportFiles, ownedArtifactPrefix, safeArtifactPath, selectReport } from "@/server/b1/report-files";
import { imageMimeFromBytes } from "@/server/b1/image-mime";
import { archivedReport } from "@/server/b1/workspace-artifacts";
import { renderReport, reportCsp, staticReportCsp, responsiveReport } from "@/server/b1/report-render";
import { registeredReport } from "@/server/b1/run-report";
import { isNativeWorkbook, reportWorkbook } from "@/server/b1/report-workbook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 下载仅携带已核验的字节与安全编码的文件名。 */
function attachment(data: Buffer, mime: string, filename: string): Response {
  return new Response(new Uint8Array(data), {headers: {"Content-Type": mime, "Content-Disposition": downloadName(filename),
    "Content-Security-Policy": "sandbox", "Referrer-Policy": "no-referrer"}});
}

/** 原件预览和离线转换使用同一份 HTML。仅历史原生图表保留执行内联脚本的权限。 */
async function deliver(
  title: string, html: string, format: string, signal: AbortSignal, policy: typeof reportCsp | typeof staticReportCsp,
): Promise<Response> {
  if (format === "html") return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": policy, "Referrer-Policy": "no-referrer", "Content-Disposition": "inline",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()" } });
  if (format !== "pdf" && format !== "docx") throw new ShopError(404, "没有这种格式的报告。");
  const bytes = await renderReport(html, format, signal, policy);
  return attachment(bytes, format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    title + "." + format);
}

/** 业务轮次以本地登记为准，只有旧会话可以按历史清单查找兼容产物。 */
export function GET(request: Request, context: {params: Promise<{id: string}>}): Promise<Response> {
  return shopEndpoint(
    /** 先校验经营者与轮次，未登记的格式不尝试猜测其他路径。 */
    async (): Promise<Response> => {
      const { owner } = shopIdentity(request);
      const { id: shop } = await context.params;
      const query = new URL(request.url).searchParams;
      const sessionId = query.get("sessionId") || "";
      const turn = query.get("turnId") || "";
      if (!/^[\w-]{1,160}$/.test(turn)) throw new ShopError(400, "分析轮次无效。");
      const format = query.get("format") || "meta";
      const current = registeredReport(owner, shop, sessionId, turn);
      if (current) {
        const { report } = current;
        if (format === "meta") return Response.json({ report });
        if (!report) throw new ShopError(404, "本轮没有已登记的报告。");
        if (format === "xlsx") {
          const bytes = current.read("xlsx");
          if (!isNativeWorkbook(bytes)) throw new ShopError(422, "已登记的工作簿损坏，请修复后下载。");
          return attachment(bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", report.title + "·经营明细.xlsx");
        }
        if (!["html", "pdf", "docx"].includes(format)) throw new ShopError(404, "没有这种格式的报告。");
        return deliver(report.title, current.read("html").toString("utf8"), format, request.signal, staticReportCsp);
      }
      const saved = archivedReport(owner,shop,sessionId,turn);
      const prefix = saved ? "" : ownedArtifactPrefix(owner,shop,sessionId);
      const files = saved?.files ?? await listReportFiles(prefix,request.signal);
      /** 仅历史文件允许从已绑定的原生目录补读。 */
      const read = async(file:typeof files[number],limit?:number): Promise<Buffer> => saved ? saved.read(file,limit) : boundedReportFile(prefix,file,request.signal,limit);
      if (format === "image") {
        const path = query.get("path");
        const file = files.find(
          /** 图片只在同一原生轮次内按已登记的安全相对路径匹配。 */
          (f: typeof files[number]): boolean => f.chat_id === turn && safeArtifactPath(path) && f.path === path && /\.(png|jpe?g|webp)$/i.test(path),
        );
        if (!file) throw new ShopError(404, "本轮没有这张图。");
        const bytes = await read(file);
        const mime=imageMimeFromBytes(bytes);
        return new Response(new Uint8Array(bytes), {headers: {"Content-Type": mime, "Content-Security-Policy": "sandbox"}});
      }
      const report = selectReport(files, turn, query.getAll("ref").filter(safeArtifactPath));
      if (format === "meta") {
        if (!report) return Response.json({report:null});
        const primary=report.html??report.nativeWorkbook!;
        const workbook=saved?.files.find(
          /** 预览地址只对应已入库的同版本文件。 */
          (file: typeof saved.files[number]): boolean => file.path === report.nativeWorkbook?.path,
        );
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
          bytes = await reportWorkbook(sources, request.signal);
        }
        if (!bytes) throw new ShopError(404, "本轮报告没有可核对的工作表。");
        return attachment(bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", report.title + "·经营明细.xlsx");
      }
      if (!["html", "pdf", "docx"].includes(format) || !report.html) throw new ShopError(404, "没有这种格式的报告。");
      const html = responsiveReport((await read(report.html)).toString("utf8"));
      return deliver(report.title, html, format, request.signal, reportCsp);
    },
  );
}
