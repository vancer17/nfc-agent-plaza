import type { ReactNode } from "react";
import type { NfcCard } from "@/domain/a1/schema";
import { isShopAppOpen, type ShopApp, type ShopConfig } from "@/domain/shops";
import { TapRecorder } from "@/components/a1/tap-recorder";
import { CustomerNotice, CustomerShell } from "./customer-shell";

interface ServicePresentation {
  shop: ShopConfig;
  homeHref: string;
  title: string;
  wide?: boolean;
  pointLabel?: string;
}

/** 未开放状态只读取门店配置，不需要创建线上入口或匿名会话。 */
export function CustomerServiceUnavailable({ shop, homeHref, title, wide = false, pointLabel }: ServicePresentation) {
  if (shop.status !== "active") return <CustomerShell shopName="门店页面" homeHref={homeHref}>
    <CustomerNotice title={shop.status === "draft" ? "门店尚未发布" : "门店暂时暂停开放"}>
      <p>{shop.status === "draft" ? "这个门店页面还未对外开放，请稍后再来。" : "门店正在调整服务，请稍后再来。"}</p>
    </CustomerNotice>
  </CustomerShell>;
  return <CustomerShell shopName={shop.merchant.name} homeHref={homeHref} title={title} wide={wide} pointLabel={pointLabel}>
    <CustomerNotice title="这项服务暂未开放" homeHref={homeHref}><p>门店暂未开放「{title}」，可返回首页查看其他服务。</p></CustomerNotice>
  </CustomerShell>;
}

/** 入口已解析后再次核对配置；旧 NFC 路由也复用相同的公开状态提示。 */
export function CustomerServiceFrame({ shop, card, app, homeHref, title, children, wide = false }: ServicePresentation & {
  card: NfcCard; app: ShopApp; children: ReactNode;
}) {
  const pointLabel = card.pointType === "online" ? undefined : card.pointLabel;
  if (!isShopAppOpen(shop, app)) return <CustomerServiceUnavailable shop={shop} homeHref={homeHref} title={title} wide={wide} pointLabel={pointLabel} />;
  // 小禾自带店名和返回控件，通话占满可视区，仍沿用统一门禁和访问统计。
  if (app === "a5") return <main className="b-site h-dvh" aria-label={title}><TapRecorder card={card} />{children}</main>;
  return <CustomerShell shopName={shop.merchant.name} homeHref={homeHref} title={title} wide={wide} pointLabel={pointLabel}>
    <TapRecorder card={card} />{children}
  </CustomerShell>;
}
