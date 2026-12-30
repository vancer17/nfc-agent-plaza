/** 顾客分享。门店和点位共用同一套开放检查和链接生成规则，二维码在本地绘制。 */
import { getServerRuntimeConfig } from "@/config/runtime";
import { NfcCardSchema } from "@/domain/a1/schema";
import { isShopAppOpen, SHOP_APPLICATIONS, shopAppSchema } from "@/domain/shops";
import { qrGeometry } from "@/lib/qr-geometry";
import { customerOrigin, customerOriginUnavailable } from "./customer-site";
import { getShopByCard, getStorefrontShop } from "./shops/store";

/** 仅编码本次请求从已发布门店和当前站点推导出的地址。 */
function customerQrResponse(href: string): Response {
  const { size, path } = qrGeometry(href);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${path}"/></svg>`;
  return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" } });
}

/** 从线上门店或实体点位生成分享信息或二维码。请求参数只能核对地址，不能指定二维码内容。 */
export async function customerShareResponse(
  request: Request, entry: { storeId: string } | { cardId: string }, format: "share" | "qr",
): Promise<Response> {
  const online = "storeId" in entry;
  const id = online ? entry.storeId : entry.cardId.toUpperCase();
  const shop = online ? getStorefrontShop(id) : NfcCardSchema.shape.cardId.safeParse(id).success ? getShopByCard(id) : null;
  const params = new URL(request.url).searchParams;
  const app = shopAppSchema.nullable().safeParse(params.get("app"));
  const headers = { "Cache-Control": "no-store" };
  if (!shop || shop.status !== "active" || !app.success || (app.data && !isShopAppOpen(shop, app.data))) {
    return Response.json({ error: "门店或所选服务当前未开放。" }, { status: 404, headers });
  }
  const origin = await customerOrigin(request);
  if (!origin) return customerOriginUnavailable();
  const homePath = (online ? "/s/" : "/t/") + encodeURIComponent(id);
  const url = new URL(homePath + (app.data ? SHOP_APPLICATIONS[app.data].path : ""), origin).href;
  if (format === "qr") {
    // 旧链接仍可直接取码。新链接在两次请求之间发生换址时要求重试，避免二维码与复制地址不一致。
    const expected = params.getAll("origin");
    if (expected.length > 1 || (expected.length === 1 && expected[0] !== origin)) {
      return Response.json({ error: "顾客入口地址已变化，请重新获取分享链接。" }, { status: 409, headers });
    }
    return customerQrResponse(url);
  }

  const query = new URLSearchParams();
  if (app.data) query.set("app", app.data);
  // 同一文档内的浏览器可能复用已解码的图片，即使响应标了 no-store。网关换址时必须更换图片 URL。
  const { customerOriginFile, customerPublicOrigin } = getServerRuntimeConfig().identity;
  if (customerOriginFile && !customerPublicOrigin) query.set("origin", origin);
  const qrPath = (online ? "/api/stores/" : "/api/stores/entry/") + encodeURIComponent(id) + "/qr";
  return Response.json({ url, homeUrl: new URL(homePath, origin).href,
    qrUrl: qrPath + (query.size ? "?" + query.toString() : "") }, { headers });
}
