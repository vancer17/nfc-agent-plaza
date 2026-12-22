/** 仅兼容旧工作台的互联书签。书签支持期结束后连同路由权限映射一起移除。 */
import { notFound, redirect } from "next/navigation";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { FEDERATION_HREF } from "@/domain/workspace-access";
import { requireWorkspacePage } from "@/server/workspace-page";

/** 只允许正式管理员转至门店管理，禁用或离线时也能进入设置。旧查询参数一律不转发。 */
export default async function Page({
  searchParams,
}: { searchParams: Promise<{ tab?: string | string[] }> }): Promise<never> {
  const { account } = await requireWorkspacePage("system.federation.manage", undefined, FEDERATION_HREF);
  if (!account) notFound();
  redirect(Array.isArray((await searchParams).tab) ? MERCHANT_ROUTES.STORES : FEDERATION_HREF);
}
