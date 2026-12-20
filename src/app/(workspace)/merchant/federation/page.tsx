/** 互联页面准入。正式管理员可在未建立本地门店的总部接收摘要。 */
import { notFound, redirect } from "next/navigation";
import type { JSX } from "react";
import { Federation } from "@/components/federation/workspace";
import { MERCHANT_ROUTES, systemHref } from "@/components/merchant-shell/navigation-items";
import { isEnabled } from "@/domain/federation";
import { nodeStatus } from "@/server/federation/node";
import { requireWorkspacePath } from "@/server/workspace-page";

export const metadata = { title: "门店互联 · AI 超市", robots: { index: false, follow: false } };

/** 即使直接访问网址，也须同时具备真实管理员身份与本机服务授权。 */
export default async function Page({
  searchParams,
}: { searchParams: Promise<Record<string, string | string[] | undefined>> }): Promise<JSX.Element> {
  const { account } = await requireWorkspacePath(MERCHANT_ROUTES.FEDERATION);
  if (!account) notFound();
  if (!isEnabled(await nodeStatus(account))) redirect(systemHref("services"));
  // 互联只接受页面内输入的邀请，旧书签不得把邀请码留在后续导航中。
  if (Object.keys(await searchParams).length) redirect(MERCHANT_ROUTES.FEDERATION);
  return <Federation />;
}
