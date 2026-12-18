/**
 * 商家经营上下文。已登录用户的经营主体与门店范围只取自服务端会话。
 * 公开门店和顾客匿名创作不使用工作台身份。
 */
import "server-only";
import { can, type AccountIdentity, type Permission } from "@/domain/account";
import type { ShopConfig } from "@/domain/shops";
import { legacyOwner } from "./account/legacy";
import { localAccounts, requireAccount } from "./account/session";
import { RequestError } from "./request";
import { listOwnedShops } from "./shops/store";

/** 演示环境仅在显式启用时使用共享范围。 */
export type MerchantContext =
  | { owner: string; mode: "demo"; account?: never }
  | { owner: string; mode: "authenticated"; account: AccountIdentity };

/** 仅演示模式使用旧归属键，正式环境每次请求重新加载会话和有效权限。 */
export function resolveMerchantContext(request?: Request | Headers): MerchantContext {
  if (!localAccounts()) return { owner: legacyOwner(), mode: "demo" };
  if (!request) throw new RequestError(401, "请先登录工作台。");
  const account = requireAccount(request);
  return { owner: account.owner, mode: "authenticated", account };
}

/** 工作台各栏目及接口通用的功能与门店校验，经营主体归属由仓储复核。 */
export function hasMerchantPermission(context: MerchantContext, permission: Permission, shop?: string): boolean {
  return context.mode === "demo" || can(context.account, permission, shop);
}

/** 从数据库按经营主体与门店授权取交集，避免下发其他门店资料。 */
export function scopedShops(context: MerchantContext): ShopConfig[] {
  return listOwnedShops(context.owner, context.account?.shopIds);
}
