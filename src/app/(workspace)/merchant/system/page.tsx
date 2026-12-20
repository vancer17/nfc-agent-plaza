/** 个人中心与管理页面入口，工作台外层负责工作台身份验证。 */
import { notFound, redirect } from "next/navigation";
import type { JSX } from "react";
import { ServiceManagement } from "@/components/federation/service-management";
import { SystemDashboard } from "@/components/account/system-dashboard";
import { MERCHANT_ROUTES, systemHref, systemSections } from "@/components/merchant-shell/navigation-items";
import { requireWorkspacePage } from "@/server/workspace-page";

export const metadata = { title: "账户与权限 · AI 超市", robots: { index: false, follow: false } };

/** 本地账户功能未启用时不提供系统管理页面。 */
export default async function Page({
  searchParams,
}: { searchParams: Promise<{ tab?: string | string[] }> }): Promise<JSX.Element> {
  const query = await searchParams;
  const { tab = "profile" } = query;
  const { account } = await requireWorkspacePage(undefined, undefined, MERCHANT_ROUTES.SYSTEM);
  if (!account || typeof tab !== "string") notFound();
  if (tab !== "profile" && !systemSections(account).some(
    /** 独立访问管理栏目时也必须具备对应权限。 */
    (item): boolean => item.tab === tab,
  )) notFound();
  if (tab === "services") {
    if (Object.keys(query).length > 1) redirect(systemHref("services"));
    return <ServiceManagement />;
  }
  return <SystemDashboard key={tab} tab={tab} />;
}
