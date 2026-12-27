/**
 * 经营端的数据范围接入点。
 *
 * 当前 Demo 的所有浏览器共享同一经营范围。以后接入商家账户时，
 * 在这里从已验证的登录态解析 owner，页面和业务仓储继续使用相同契约。
 * 顾客的匿名创作、会员及访问会话不通过此入口解析。
 */
import "server-only";
import { getServerRuntimeConfig } from "@/config/runtime";

export interface MerchantContext {
  /** 服务端经营数据归属键；兼容已有门店、会话与任务的 owner 字段。 */
  owner: string;
  /** 当前仅实现共享演示模式。 */
  mode: "demo";
}

/** 新安装使用稳定范围；旧安装可显式配置原 owner，避免重写历史关联。 */
const DEFAULT_DEMO_OWNER = "demo-merchant";

/** 仅服务端配置决定 Demo 范围，请求 Cookie 或查询参数不能切换 owner。 */
export function resolveMerchantContext(request?: Request | Headers): MerchantContext {
  // 请求参数保留为未来商家登录态的接入位置，当前 Demo 不依赖浏览器身份。
  void request;
  return { owner: getServerRuntimeConfig().identity.demoMerchantOwner || DEFAULT_DEMO_OWNER, mode: "demo" };
}
