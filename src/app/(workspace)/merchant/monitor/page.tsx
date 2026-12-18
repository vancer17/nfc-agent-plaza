/** 门店监控入口。只传递当前经营范围内的店名和编号，确认授权前不返回设备。 */
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { JSX } from "react";
import { MonitorGate, MonitorSelection, type MonitorShop } from "@/components/monitor/monitor-gate";
import { cameraAccess } from "@/domain/account";
import { scopedShops } from "@/server/merchant-context";
import { boundChannels, monitorConfig } from "@/server/monitor/access";
import { requireWorkspacePage } from "@/server/workspace-page";

export const metadata = { title: "门店监控 · AI 超市", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

/** 登录后只有一家可监控门店时直接预览，多店保留选择入口。 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ shop?: string | string[] }>;
}): Promise<JSX.Element> {
  const { shop } = await searchParams;
  const incoming = await headers();
  if (Array.isArray(shop)) notFound();
  const context = await requireWorkspacePage("monitor.view", shop,
    "/merchant/monitor" + (shop ? "?" + new URLSearchParams({ shop }) : ""));
  const account = context.account;
  const shops = scopedShops(context).filter(
    /** 只提供已登记且与当前账号的通道权限有交集的门店。 */
    ({ merchant }): boolean => {
      if (!account) return true;
      const allowed = cameraAccess(account, merchant.id);
      return boundChannels(merchant.id).some(
        /** 只在本机已登记通道上应用旧账号范围。 */ (id): boolean => allowed === null || allowed.includes(id),
      );
    },
  ).map(
    /** 浏览器只需显示门店名称与导航编号，不能携带完整门店记录。 */
    ({ merchant }): MonitorShop => ({ id: merchant.id, name: merchant.name }),
  );
  const target = shop ?? (account && shops.length === 1 ? shops[0].id : undefined);
  if (target === undefined) return <MonitorSelection shops={shops} authenticated={!!account} />;
  const selected = shops.find(
    /** 不接受重复参数及其他经营主体的门店编号。 */
    (entry): boolean => entry.id === target,
  );
  if (!selected) notFound();
  const config = monitorConfig();
  const enabled = !!config && incoming.get("host") === new URL(config.origin).host;
  return (
    <MonitorGate
      shopId={selected.id}
      shopName={selected.name}
      shops={shops}
      enabled={enabled}
      sessionId={account?.sessionId}
    />
  );
}
