/** 经营工作台的门店登记和管理列表。 */
import { redirect } from "next/navigation";
import { FEDERATION_HREF } from "@/domain/workspace-access";
import { requireWorkspacePath } from "@/server/workspace-page";
import type { Metadata } from "next";
import type { JSX } from "react";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { StoreDirectory } from "@/components/shops/store-directory";
import { ServiceProvider } from "@/components/federation/navigation-sync";
import { can } from "@/domain/account";

export const metadata: Metadata = { title: "门店管理 · AI 超市" };

/** 门店管理保留演示登记能力。互联仅对正式管理员开放，查询串不能授予访问权。 */
export default async function StoreDirectoryPage({
  searchParams,
}: { searchParams: Promise<{ tab?: string | string[] }> }): Promise<JSX.Element> {
  const { account } = await requireWorkspacePath(MERCHANT_ROUTES.STORES);
  const canFederate = !!account && can(account, "system.federation.manage");
  const query = await searchParams;
  const { tab } = query;
  if (tab === "federation" && Object.keys(query).some(
    /** 只保留目录已有的筛选项。 */ (key): boolean => !["tab", "q", "status"].includes(key),
  )) redirect(FEDERATION_HREF);
  const directory = <StoreDirectory canCreate={account?.role !== "staff"} canFederate={canFederate}
    initialFederation={canFederate && tab === "federation"} />;
  // 开关只服务本页，切换账号时清空旧会话的状态和邀请。
  return canFederate ? <ServiceProvider key={account.sessionId}>{directory}</ServiceProvider> : directory;
}
