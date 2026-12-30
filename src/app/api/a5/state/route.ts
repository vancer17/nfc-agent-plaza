/** 碰卡店长会话控制，仅操作本次接待。 */
import { callSchema, readState } from "@/server/a5/session";
import { readShopJson, sameShopOrigin, shopEndpoint } from "@/server/shops/http";

/** 按通话编号恢复最新意向。 */
export async function POST(request: Request): Promise<Response> {
  return shopEndpoint(/** 权限和轮次在事务内复核。 */ async () => {
    sameShopOrigin(request);
    const { callId } = callSchema.parse(await readShopJson(request));
    return Response.json(readState(request, callId));
  });
}
