/** 服务端工作台入口校验。页面可独立请求，不能只依赖共用布局和菜单隐藏。 */
import "server-only";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { Permission } from "@/domain/account";
import { workspacePermission } from "@/domain/workspace-access";
import { hasMerchantPermission, resolveMerchantContext, type MerchantContext } from "./merchant-context";
import { RequestError } from "./request";

/** 未登录时返回登录入口，越权时不暴露门店及业务资源是否存在。 */
export async function requireWorkspacePage(
  permission?: Permission, shop?: string, next = "/merchant",
): Promise<MerchantContext> {
  const incoming = await headers();
  let context: MerchantContext;
  try {
    context = resolveMerchantContext(incoming);
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) redirect("/login?next=" + encodeURIComponent(incoming.get("x-plaza-return") || next));
    if (error instanceof RequestError && error.status === 403) notFound();
    throw error;
  }
  if (permission && !hasMerchantPermission(context, permission, shop)) notFound();
  return context;
}

/** 页面与导航复用同一组栏目权限；只接受服务端指定的已知业务路径。 */
export function requireWorkspacePath(path: string, shop?: string): Promise<MerchantContext> {
  const permission = workspacePermission(path);
  if (!permission) notFound();
  return requireWorkspacePage(permission, shop, path);
}
