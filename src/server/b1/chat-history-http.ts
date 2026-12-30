/** 经营会话历史 HTTP 入口。每次从登录身份和业务范围重新授权，管理和删除要求同源。 */
import { z } from "zod";
import { titleBatchLimit } from "@/domain/b1/history";
import { deleteHistory as removeSession, historyAction, historyDetail, listHistory, manageHistory, titleUpdates } from "./history";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError } from "@/server/shops/http";
import { chatContext } from "./group-scope";

const actionSchema = z.strictObject({
  sessionId: z.uuid(), action: historyAction, title: z.string().max(72).optional(),
});

/** 读取单店或跨店的本地目录，有会话编号时返回该会话可见详情。 */
export function getHistory(request: Request, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 将查询条件限制在当前门店范围内，返回统一历史响应。 */
    (): Response => {
      const { owner, scope } = chatContext(request, shopId);
      const params = new URL(request.url).searchParams;
      const id = params.get("sessionId");
      const titles = params.get("titles");
      if (titles !== null) {
        const ids = z.array(z.uuid()).min(1).max(titleBatchLimit).safeParse(titles.split(","));
        if (!ids.success || id !== null || params.getAll("titles").length !== 1) throw new ShopError(422, "请核对要刷新的会话。");
        return Response.json({ sessions: titleUpdates(owner, scope, ids.data) });
      }
      return Response.json(id === null ? { sessions: listHistory(owner, scope, params.get("archived") === "true") }
        : { session: historyDetail(owner, scope, id) });
    },
  );
}

/** 校验会话管理请求，返回改名、置顶或归档操作后的目录项。 */
export function patchHistory(request: Request, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 根据登录范围校验操作与目标会话，拒绝未声明的参数。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const { owner, scope } = chatContext(request, shopId);
      const body = actionSchema.safeParse(await readShopJson(request));
      if (!body.success) throw new ShopError(422, "请检查会话、管理操作与标题长度。");
      const { sessionId, action, title } = body.data;
      return Response.json({ session: manageHistory(owner, scope, sessionId, action, title) });
    },
  );
}

/** 对指定业务会话执行受控删除，只有停止和本地清理完成才返回成功。 */
export function deleteHistory(request: Request, shopId?: string): Promise<Response> {
  return shopEndpoint(
    /** 核对同源、业务范围和会话编号，等待仓储完成删除。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const { owner, scope } = chatContext(request, shopId);
      const id = z.uuid().safeParse(new URL(request.url).searchParams.get("sessionId"));
      if (!id.success) throw new ShopError(422, "请选择要删除的会话。");
      await removeSession(owner, scope, id.data);
      return Response.json({ ok: true });
    },
  );
}
