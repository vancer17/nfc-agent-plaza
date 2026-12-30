/** B1 隔离计算的取件及回执入口，服务身份与本轮工具授权缺一不可。 */
import { workspaceFileLimit } from "@/domain/b1/workspace";
import { analysisCommand, productHeader } from "@/domain/b1/analysis";
import { storeToolHeader } from "@/domain/b1/execution";
import { runAnalysis } from "@/server/b1/run-analysis";
import { requireWorker } from "@/server/b1/worker-auth";
import { boundedBody } from "@/server/request";
import { ShopError, shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 按当前工具授权处理一次内部操作，禁止通过页面登录态下载原件。 */
export function POST(request: Request): Promise<Response> {
  return shopEndpoint(
    /** 凭据在请求体解析之前校验，所有输入均限长。 */
    async (): Promise<Response> => {
      requireWorker(request);
      const token = request.headers.get(storeToolHeader);
      if (!token) throw new ShopError(403, "缺少本轮工具授权。");
      const header = request.headers.get(productHeader);
      if (header && header.length > 4096) throw new ShopError(413, "交付元数据过长。");
      const bytes = header ? Buffer.from(header, "base64url") : await boundedBody(request, 64 * 1024);
      let body: unknown;
      try { body = JSON.parse(bytes.toString("utf8")); }
      catch { throw new ShopError(400, "计算请求格式无效。"); }
      const command = analysisCommand.parse(body);
      if (Boolean(header) !== (command.action.op === "deliver")) throw new ShopError(422, "交付操作不匹配。");
      return runAnalysis(token, command, request.signal, header ? await boundedBody(request, workspaceFileLimit) : undefined);
    },
  );
}
