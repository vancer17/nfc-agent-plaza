/** 当前经营者的 B2 待确认与历史反馈队列、任务和门店回复设置。 */
import { b2Endpoint, b2Json } from "@/server/b2/http";
import { getB2Workspace } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
import { RequestError } from "@/server/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 仅允许按当前门店的真实反馈、审核范围和正整数页码查询。 */
export function GET(request: Request): Promise<Response> {
  return b2Endpoint(/** 先解析登录范围，再将筛选条件交给仓储。 */ (): Response => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const query = new URL(request.url).searchParams;
    const tab = query.get("tab") ?? "pending";
    const page = query.get("page") ?? "1";
    if ((tab !== "pending" && tab !== "history") || !/^[1-9]\d*$/u.test(page) || !Number.isSafeInteger(Number(page))
      || (query.has("mode") && query.get("mode") !== "feedback")) {
      throw new RequestError(422, "请检查反馈列表的筛选条件和页码。");
    }
    return b2Json(getB2Workspace(owner, query.get("shop"), Number(page), tab));
  });
}
