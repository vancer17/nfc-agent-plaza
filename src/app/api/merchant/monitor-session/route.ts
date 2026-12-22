/** 供工作台同源解锁和锁定视频墙，访问码不进入地址、前端存储或日志。 */
import { z } from "zod";
import { monitorSession } from "@/server/monitor/access";
import { readShopJson, sameShopOrigin, shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";

/** 验证本机监控口令并签发限时会话。 */
export function POST(request: Request): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { accessKey } = z.object({ accessKey: z.string().trim().max(128) }).strict().parse(await readShopJson(request));
    return monitorSession(request, accessKey);
  });
}

/** 退出时无需依赖仍然可用的边缘网关。 */
export function DELETE(request: Request): Promise<Response> {
  return shopEndpoint(() => {
    sameShopOrigin(request);
    return monitorSession(request, null);
  });
}
