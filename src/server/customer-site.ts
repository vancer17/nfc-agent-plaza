/** 顾客链接、二维码及页面元数据共用同一个公开站点地址。 */
import { open } from "node:fs/promises";
import { isIPv4 } from "node:net";
import ipaddr from "ipaddr.js";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { getServerRuntimeConfig } from "@/config/runtime";
import { selectShopCover, type ShopConfig } from "@/domain/shops";

/** 从网关原子更新的只读文件读取单行私网地址。文件未就绪或损坏时停止分享，不能退回工作台地址。 */
async function lanOrigin(path: string): Promise<string | null> {
  try {
    const file = await open(path, "r");
    try {
      // 一个带协议的 IPv4 地址只有二十余字节，限制读取长度，拒绝额外内容。
      const { bytesRead, buffer } = await file.read(Buffer.alloc(64));
      if (bytesRead === buffer.length) return null;
      const value = buffer.toString("utf8", 0, bytesRead).trim();
      const match = /^https?:\/\/([\d.]+)\/?$/u.exec(value);
      if (!match || !isIPv4(match[1]) || ipaddr.parse(match[1]).range() !== "private") return null;
      return new URL(value).origin;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** 双入口只从固定站点和网关当前地址选择。Host 只用于精确匹配，转发头不能提供新的站点。 */
async function gatewayOrigin(request: Request, site: URL, file: string): Promise<string | null> {
  const host = (request.headers.get("host") ?? new URL(request.url).host).toLowerCase();
  if (host === site.host || (!site.port && host === site.hostname + (site.protocol === "https:" ? ":443" : ":80"))) {
    return site.origin;
  }
  const lan = await lanOrigin(file);
  if (!lan || !lan.startsWith("http://")) return null;
  const ip = new URL(lan).hostname;
  // 本机管理端复制的链接供同一局域网的顾客使用，不能包含回环地址或后端端口。
  if (host === ip || host === ip + ":80" || host === "127.0.0.1:3189" || host === "127.0.0.1:13189") return lan;
  return host === ip + ":8443" ? "https://" + ip + ":8443" : null;
}

/** 单独配置固定站点或网关文件时始终使用该来源。都未配置时沿用原有代理规则。 */
export async function customerOrigin(request: Request): Promise<string | null> {
  const { customerPublicOrigin, customerOriginFile } = getServerRuntimeConfig().identity;
  const configured = customerPublicOrigin.trim();
  if (configured) {
    if (!URL.canParse(configured)) return null;
    const url = new URL(configured);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return customerOriginFile ? gatewayOrigin(request, url, customerOriginFile) : url.origin;
  }
  if (customerOriginFile) return lanOrigin(customerOriginFile);
  const url = new URL(request.url);
  const host = request.headers.get("host")?.trim();
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0].trim();
  const protocol = forwarded === "http" || forwarded === "https" ? forwarded + ":" : url.protocol;
  // 直接赋值 url.host 会保留上游的非标准端口，导致 https://门店地址 被拼上 :3189。
  const authority = host && /^[a-zA-Z0-9.\-\[\]:]+$/.test(host) ? host : url.host;
  const origin = protocol + "//" + authority;
  return URL.canParse(origin) ? new URL(origin).origin : null;
}

/** 地址未就绪时，链接和二维码都返回可重试的错误，不暴露文件路径或生成错误卡片。 */
export function customerOriginUnavailable(): Response {
  return Response.json({ error: "暂时无法获取顾客入口地址，请检查门店网络和入口配置后重试。" },
    { status: 503, headers: { "Cache-Control": "no-store" } });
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
  const origin = await customerOrigin(new Request("http://localhost", { headers: requestHeaders }));
  const title = shop.merchant.name + " · " + pageTitle;
  const description = shop.merchant.description.trim() || "查看" + shop.merchant.name + "的门店资料与可用服务。";
  if (!origin) return { title, description };
  const url = new URL(pagePath, origin).href;
  const photo = selectShopCover(shop.photos);
  const images = photo ? [{ url: new URL("/api/shop-photos/" + encodeURIComponent(shop.merchant.id)
    + "/" + encodeURIComponent(photo.id), origin).href, alt: shop.merchant.name + "门店封面" }] : [];
  return { title, description, metadataBase: new URL(origin), alternates: { canonical: url },
    openGraph: { title, description, url, type: "website", locale: "zh_CN", images } };
}
