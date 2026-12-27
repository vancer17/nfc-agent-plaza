/** 商家主动批量起草、停止或标为无需回复。采用与撤销沿用 /api/b2/review 的独立版本检查。 */
import { applyB2Batch, getB2BatchProgress } from "@/server/b2/batch";
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 可在跨页或后台重新打开时查询同一门店的批次。 */
export function GET(request: Request): Promise<Response> {
  return b2Endpoint(() => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const query = new URL(request.url).searchParams;
    return b2Json({ progress: getB2BatchProgress(owner, { shopId: query.get("shop"), batchId: query.get("batch") }) });
  });
}

/** 只接收操作标识、评价编号和版本信息，不接受客户端提供的评价、草稿或执行结果。 */
export function POST(request: Request): Promise<Response> {
  return b2Endpoint(async () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    return b2Json(applyB2Batch(owner, await readB2Json(request)));
  });
}
