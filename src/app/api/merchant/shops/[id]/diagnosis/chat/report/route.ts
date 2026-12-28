/** 商户的单轮报告与按需导出。每个格式使用同一份登记产物以及相同的门店、会话和轮次授权。 */
import { shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { z } from "zod";
import { workspaceMimes } from "@/domain/b1/workspace";
import { downloadName } from "@/server/b1/report-files";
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

/** 业务轮次与共享成果只按本地登记读取。报告预览、打印和文档转换使用同一份原件。 */
export function GET(request: Request, context: {params: Promise<{id: string}>}): Promise<Response> {
  return shopEndpoint(
    /** 先校验经营者与轮次，未登记的格式不尝试猜测其他路径。 */
    async (): Promise<Response> => {
      const { owner } = shopIdentity(request);
      const { id: shop } = await context.params;
      const query = new URL(request.url).searchParams;
      const sessionId = query.get("sessionId") || "";
      const turn = query.get("turnId") || "";
      if (!z.uuid().safeParse(sessionId).success || !/^[\w-]{1,160}$/.test(turn)) {
        throw new ShopError(400, "分析会话或轮次无效。");
      }
      const format = query.get("format") || "meta";
      if (!["meta", "xlsx", "html", "pdf", "docx"].includes(format)) throw new ShopError(404, "没有这种格式的报告。");
      const source = format === "meta" || format === "xlsx" ? format : "html";
      const { report, body, legacy } = registeredReport(owner, shop, sessionId, turn, source, request.signal);
      if (format === "meta") return Response.json({ report });
      if (!report || !body) throw new ShopError(404, "本轮没有已登记的报告。");
      const data = Array.isArray(body) ? await reportWorkbook(body, request.signal) : body;
      if (format === "xlsx") {
        if (!isNativeWorkbook(data)) throw new ShopError(422, "已登记的工作簿损坏，请修复后下载。");
        return attachment(data, workspaceMimes[".xlsx"], report.title + "·经营明细.xlsx");
      }
      const html = data.toString("utf8");
      return deliver(report.title, legacy ? responsiveReport(html) : html, format, request.signal,
        legacy ? reportCsp : staticReportCsp);
    },
  );
}
