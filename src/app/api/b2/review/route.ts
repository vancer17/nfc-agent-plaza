/** B2 商户审核。单条与批量共用服务端范围、版本及资格检查，不触发发送。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { reviewB2Tasks } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 对请求中的同店任务原子记录采纳、跳过或撤销决定。 */
export function POST(request: Request): Promise<Response> {
  return b2Endpoint(/** 限制为本工作台当前登录的经营者。 */ async (): Promise<Response> => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    return b2Json({ tasks: reviewB2Tasks(owner, await readB2Json(request)) });
  });
}
