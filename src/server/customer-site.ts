/** 顾客链接、二维码及页面元数据共用同一个公开站点地址。 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { getServerRuntimeConfig } from "@/config/runtime";
import type { ShopConfig } from "@/domain/shops";

/** 配置优先；未配置时使用实际请求地址，兼容局域网与反向代理。 */
export function customerOrigin(request: Request): string {
  const configured = getServerRuntimeConfig().identity.customerPublicOrigin.trim();
  if (configured) {
    const url = new URL(configured);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new Error("CUSTOMER_PUBLIC_ORIGIN 必须是完整的 HTTP(S) 站点地址。");
    }
    return url.origin;
  }
  const url = new URL(request.url);
  const host = request.headers.get("host")?.trim();
  if (host && /^[a-zA-Z0-9.\-\[\]:]+$/.test(host)) url.host = host;
  const protocol = request.headers.get("x-forwarded-proto")?.split(",")[0].trim();
  if (protocol === "http" || protocol === "https") url.protocol = protocol + ":";
  return url.origin;
}

/** 草稿和暂停门店不把店名、简介或封面放进分享信息。 */
export async function customerPageMetadata(
  shop: Pick<ShopConfig, "merchant" | "photos" | "status"> | null,
  pagePath: string,
  pageTitle: string,
): Promise<Metadata> {
  if (!shop || shop.status !== "active") {
    return { title: "门店页面暂不可用", description: "此门店页面当前未开放。",
      robots: { index: false, follow: false } };
  }
  const requestHeaders = await headers();
  const origin = customerOrigin(new Request("http://localhost", { headers: requestHeaders }));
  const url = new URL(pagePath, origin).href;
  const title = shop.merchant.name + " · " + pageTitle;
  const description = shop.merchant.description.trim() || "查看" + shop.merchant.name + "的门店资料与可用服务。";
  const photo = shop.photos.find(photo => photo.visible && photo.cover && photo.itemId === null)
    ?? shop.photos.find(photo => photo.visible && photo.itemId === null);
  const images = photo ? [{ url: new URL("/api/shop-photos/" + encodeURIComponent(shop.merchant.id)
    + "/" + encodeURIComponent(photo.id), origin).href, alt: shop.merchant.name + "门店封面" }] : [];
  return { title, description, metadataBase: new URL(origin), alternates: { canonical: url },
    openGraph: { title, description, url, type: "website", locale: "zh_CN", images } };
}
