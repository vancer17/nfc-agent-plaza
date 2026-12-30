/** 碰卡 AI 店长工作台。经营者登录态与顾客通话凭据分离。 */
import { readSettings, saveSettingsSchema, updateSettings, versions } from "@/server/a5/profile";
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";

/** 门店路径参数来自工作台选店。 */
type Context = { params: Promise<{shopId: string}> };

/** 读取最新草稿及双版本号。 */
export async function GET(request: Request, { params }: Context): Promise<Response> {
  return shopEndpoint(/** 经营者归属在仓储复核。 */ async () =>
    Response.json(readSettings(shopIdentity(request).owner, (await params).shopId)));
}

/** 保存草稿或发布接待资料。 */
export async function PUT(request: Request, { params }: Context): Promise<Response> {
  return shopEndpoint(/** 解析有界的门店资料请求。 */ async () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    return Response.json(updateSettings(owner, (await params).shopId, saveSettingsSchema.parse(await readShopJson(request))));
  });
}

/** 仅撤下公开版本，保留商家草稿。 */
export async function DELETE(request: Request, { params }: Context): Promise<Response> {
  return shopEndpoint(/** 核对版本防止旧页面误关店长。 */ async () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    return Response.json(updateSettings(owner, (await params).shopId, versions.parse(await readShopJson(request))));
  });
}
