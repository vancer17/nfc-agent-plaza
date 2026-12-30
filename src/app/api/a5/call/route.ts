/** 碰卡店长接通接口，只按实体入口或授权预览创建会话。 */
import { entrySchema } from "@/domain/a5/types";
import { openCall } from "@/server/a5/session";
import { readShopJson, sameShopOrigin, shopEndpoint } from "@/server/shops/http";

/** 新通话签发独立的匿名凭据，浏览器脚本不可读取。 */
export async function POST(request: Request): Promise<Response> {
  return shopEndpoint(/** 接通预览与顾客入口共享参数校验。 */ async () => {
    sameShopOrigin(request);
    const { body, cookie } = openCall(request, entrySchema.parse(await readShopJson(request)));
    return Response.json(body, { headers: cookie ? { "Set-Cookie": cookie } : {} });
  });
}
