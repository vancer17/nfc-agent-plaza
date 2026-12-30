/** 实体点位的分享信息与二维码共用公开站点地址。 */
import { isShopAppOpen, SHOP_APPLICATIONS, shopAppSchema } from "@/domain/shops";
import { customerOrigin, customerOriginUnavailable } from "@/server/customer-site";
import { getShopByCard } from "@/server/shops/store";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ cardId: string }> }) {
  const cardId = (await params).cardId.toUpperCase();
  const shop = /^[A-Z0-9]{6}$/.test(cardId) ? getShopByCard(cardId) : null;
  const destination = shopAppSchema.nullable().safeParse(new URL(request.url).searchParams.get("app"));
  if (!shop || shop.status !== "active" || !destination.success ||
      (destination.data && !isShopAppOpen(shop, destination.data))) {
    return Response.json({ error: "门店或所选服务当前未开放。" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const homePath = "/t/" + cardId;
  const suffix = destination.data ? SHOP_APPLICATIONS[destination.data].path : "";
  const origin = await customerOrigin(request);
  if (!origin) return customerOriginUnavailable();
  return Response.json({ url: new URL(homePath + suffix, origin).href, homeUrl: new URL(homePath, origin).href,
    qrUrl: "/api/stores/entry/" + cardId + "/qr" + (destination.data ? "?app=" + destination.data : "") },
    { headers: { "Cache-Control": "no-store" } });
}
