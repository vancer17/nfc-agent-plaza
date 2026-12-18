/** 仅供独立签发的现场取景任务。路径只用于选择门店，授权前不返回设备信息。 */
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { JSX } from "react";
import { MonitorGate } from "@/components/monitor/monitor-gate";
import { monitorConfig } from "@/server/monitor/access";
import { listOwnedShops } from "@/server/shops/store";
import { legacyOwner } from "@/server/account/legacy";
import { localAccounts } from "@/server/account/session";

export const metadata = { title: "现场取景 · AI 超市", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

/** 安装入口使用独立会话，无商家视频墙和经营导航。 */
export default async function Page({ params }: { params: Promise<{ shop: string }> }): Promise<JSX.Element> {
  const { shop } = await params;
  const incoming = await headers();
  if (!/^[A-Za-z0-9_-]{1,90}$/.test(shop)) notFound();
  // 未配对时，正式站不透露门店是否存在、名称或所属经营者。
  const local = localAccounts();
  const selected = local ? undefined : listOwnedShops(legacyOwner()).find(
    /** 旧演示环境沿用原入口的门店标题。 */
    ({ merchant }): boolean => merchant.id === shop,
  );
  if (!local && !selected) notFound();
  const config = monitorConfig();
  const enabled = !!config && incoming.get("host") === new URL(config.origin).host;
  return (
    <main className="b-site">
      <MonitorGate key={shop} shopId={shop} shopName={selected?.merchant.name ?? ""} enabled={enabled} install />
    </main>
  );
}
