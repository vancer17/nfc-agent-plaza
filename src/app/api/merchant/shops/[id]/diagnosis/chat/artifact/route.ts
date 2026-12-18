/** 仅下载当前经营者、本店、本原生会话已登记的文件。 */
import { archivedWorkspacePath } from "@/server/b1/workspace-artifacts";
import { basename } from "node:path/posix";
import { shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { downloadName, fetchReportFile, listReportFiles, ownedArtifactPrefix, safeArtifactPath } from "@/server/b1/report-files";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request, context: {params: Promise<{id: string}>}) {
  return shopEndpoint(async () => {
    const { id } = await context.params;
    const { owner } = shopIdentity(request, "diagnosis.view", id);
    const query = new URL(request.url).searchParams;
    const sessionId=query.get("sessionId")??"",turnId=query.get("turnId");
    const path = query.get("path");
    if (!safeArtifactPath(path)) throw new ShopError(400, "分析文件链接格式无效。");
    if(turnId!==null) {
      if(!/^[\w-]{1,160}$/.test(turnId))throw new ShopError(400,"分析轮次无效。");
      const frozen=archivedWorkspacePath(owner,id,sessionId,turnId,path);
      if(frozen)return new Response(new Uint8Array(frozen.bytes),{headers:{"Content-Type":frozen.item.mime,
        "Content-Disposition":downloadName(frozen.item.title),"Content-Security-Policy":"sandbox","Referrer-Policy":"no-referrer"}});
    }
    const prefix=ownedArtifactPrefix(owner,id,sessionId);
    const files = await listReportFiles(prefix, request.signal);
    if (!files.some(f => f.path === path && (!turnId || f.chat_id===turnId))) throw new ShopError(404, "这份文件未登记在本次对话中。");
    const file = await fetchReportFile(prefix, path, request.signal);
    return new Response(file.body, { headers: {
      "Content-Type": "application/octet-stream", "Content-Disposition": downloadName(basename(path)),
      "Content-Security-Policy": "sandbox", "Referrer-Policy": "no-referrer",
    } });
  });
}
