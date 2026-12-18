/**
 * 工作台页面与导航共用的栏目准入规则。门店、设备及操作范围另由服务端复核。
 * 个人中心按登录身份开放，具体管理操作由各自权限控制。
 */
import type { Permission } from "./account";

/** 按栏目地址匹配权限，忽略筛选参数。未知页面没有隐含权限。 */
export function workspacePermission(pathname: string): Permission | undefined {
  const path = pathname.split(/[?#]/, 1)[0].replace(/\/$/, "");
  if (path === "/merchant" || path === "/merchant/reviews" || path === "/merchant/touchpoints"
      || path === "/agents/experience-assistant" || path === "/agents/tap-member") return "store.view";
  if (path === "/merchant/stores" || path.startsWith("/merchant/stores/")) return "store.manage";
  if (path === "/merchant/monitor") return "monitor.view";
  if (path === "/agents/operation-diagnosis" || path.startsWith("/agents/operation-diagnosis/")) return "diagnosis.view";
  if (path === "/agents/review-reply") return "reviews.manage";
  if (path === "/agents/tap-video" || path === "/agents/content-workspace" ||
    path.startsWith("/agents/content-workspace/")) return "content.manage";
  return undefined;
}
