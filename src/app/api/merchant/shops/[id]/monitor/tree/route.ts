/** 保存门店的机位别名、顺序、分组和预览可见性。 */
import { monitorTreeSchema } from "@/domain/monitor-tree";
import { requireMonitorAccess } from "@/server/monitor/access";
import { saveMonitorTree } from "@/server/monitor/tree";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export function PUT(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const auth = await requireMonitorAccess(request);
    const input = monitorTreeSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查设备树的名称、分组及机位编号。");
    const tree = saveMonitorTree(shopIdentity(request).owner, id, auth, input.data);
    return Response.json({ tree });
  });
}
