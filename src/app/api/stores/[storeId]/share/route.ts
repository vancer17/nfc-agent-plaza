/** 已公开门店的稳定分享地址；读取不创建访问或业务记录。 */
import { isShopAppOpen, SHOP_APPLICATIONS, shopAppSchema } from "@/domain/shops";
import { customerOrigin, customerOriginUnavailable } from "@/server/customer-site";
import { getStorefrontShop } from "@/server/shops/customer-entry";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ storeId: string }> }) {
  const { storeId } = await params;
  const shop = getStorefrontShop(storeId);
  const destination = shopAppSchema.nullable().safeParse(new URL(request.url).searchParams.get("app"));
  if (!shop || shop.status !== "active" || !destination.success ||
      (destination.data && !isShopAppOpen(shop, destination.data))) {
    return Response.json({ error: "门店或所选服务当前未开放。" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const homePath = "/s/" + encodeURIComponent(storeId);
  const suffix = destination.data ? SHOP_APPLICATIONS[destination.data].path : "";
  const origin = await customerOrigin(request);
  if (!origin) return customerOriginUnavailable();
  return Response.json({ url: new URL(homePath + suffix, origin).href, homeUrl: new URL(homePath, origin).href,
    qrUrl: "/api/stores/" + encodeURIComponent(storeId) + "/qr" + (destination.data ? "?app=" + destination.data : "") },
    { headers: { "Cache-Control": "no-store" } });
}
