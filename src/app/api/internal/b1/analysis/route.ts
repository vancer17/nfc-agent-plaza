/** B1 隔离计算的取件及回执入口，服务身份与本轮工具授权缺一不可。 */
import { analysisCommand } from "@/domain/b1/analysis";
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
      const bytes = await boundedBody(request, 576 * 1024);
      let body: unknown;
      try { body = JSON.parse(bytes.toString("utf8")); }
      catch { throw new ShopError(400, "计算请求格式无效。"); }
      return runAnalysis(token, analysisCommand.parse(body), request.signal);
    },
  );
}
