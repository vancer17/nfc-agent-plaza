/** B1 单店和跨店受理接口，仅通过当前登录身份和范围键访问持久化业务轮次。 */
import { acceptChatRun, findRun } from "./chat-runs";
import { boundedBody } from "@/server/request";
import { sameShopOrigin, shopEndpoint, ShopError } from "@/server/shops/http";
import { chatContext } from "./group-scope";

/** 校验同源及权限，使用客户端请求编号幂等受理，返回可供订阅的轮次。 */
export function postRuns(request: Request, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 解析当前请求的内容和资料，受理成功后即可断开。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const context = chatContext(request, shopId);
      const bytes = await boundedBody(request, 65536);
      let body: unknown;
      try { body = JSON.parse(bytes.toString("utf8")); }
      catch { throw new ShopError(400, "对话请求格式有误，请先将附件上传至工作区。"); }
      return Response.json(acceptChatRun(body, context, request.headers.get("X-B1-Request-Id")), { status: 202 });
    },
  );
}

/** 返回同范围的原请求回执或某会话最后一轮状态。 */
export function getRuns(request: Request, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 始终在当前经营者下查询，回执丢失时不重复派发。 */
    (): Response => {
      const { owner, scope } = chatContext(request, shopId);
      const q = new URL(request.url).searchParams;
      const run = q.has("requestId") ? findRun(owner, scope, "request_id", q.get("requestId"))
        : findRun(owner, scope, "session", q.get("sessionId"));
      return Response.json({ run });
    },
  );
}
