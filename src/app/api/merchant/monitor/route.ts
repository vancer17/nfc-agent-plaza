/** 跨店监控墙，门店范围根据当前经营者计算，客户端只能保存画格顺序和分屏数。 */
import { mixedMonitorLayoutSchema } from "@/domain/monitor";
import { requireMonitorAccess } from "@/server/monitor/access";
import { mixedWall } from "@/server/monitor/mixed-wall";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const auth = await requireMonitorAccess(request);
    return Response.json(mixedWall(shopIdentity(request).owner, auth));
  });
}

export function PUT(request: Request) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const auth = await requireMonitorAccess(request);
    const input = mixedMonitorLayoutSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查分屏布局和画面顺序。");
    return Response.json(mixedWall(shopIdentity(request).owner, auth, input.data));
  });
}
