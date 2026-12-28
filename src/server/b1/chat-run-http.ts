/** B1 经营诊断的用户停止请求。按业务范围鉴权，无需连接执行子进程。 */
import { sameShopOrigin, shopEndpoint } from "@/server/shops/http";
import { stopChatRun } from "./chat-runs";
import { chatContext } from "./group-scope";

/** 记录当前经营者对指定轮次的停止请求并返回服务器确认的状态。 */
export function deleteRun(request: Request, runId: string, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 拒绝跨源提交并重算当前可见范围。 */
    (): Response => {
      sameShopOrigin(request);
      const { owner, scope } = chatContext(request, shopId);
      return Response.json(stopChatRun(owner, scope, runId));
    },
  );
}
