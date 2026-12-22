/**
 * 工作台页面与导航共用的栏目准入规则。门店、设备及操作范围另由服务端复核。
 * 个人中心按登录身份开放，具体管理操作由各自权限控制。
 */
import type { Permission } from "./account";

/** 客流共享的唯一回跳落点，不携带邀请内容或选中的门店。 */
export const FEDERATION_HREF = "/merchant/stores?tab=federation";

/** 标定任务编号仅用于定位。每次读取都由正式账户、门店范围和有效独立任务共同核验。 */
export const calibrationPath = /^\/ops\/camera-tasks\/([A-Za-z0-9_-]{1,90})\/calibration\/[a-f0-9]{32}$/;

/** 旧书签与第 3 版风险告知所指的入口共用回跳规则。重复标签只返回目录，不选中共享。 */
export function federationReturn(path: string): string | undefined {
  if (!path.startsWith("/merchant/")) return;
  const url = new URL(path, "https://workspace.invalid");
  const route = url.pathname.replace(/\/$/, "");
  const tabs = url.searchParams.getAll("tab");
  if (route === "/merchant/federation") return tabs.length > 1 ? "/merchant/stores" : FEDERATION_HREF;
  if (route === "/merchant/system" && tabs.includes("services"))
    return tabs.length === 1 ? FEDERATION_HREF : route;
  if (route === "/merchant/stores" && tabs.includes("federation"))
    return tabs.length === 1 ? FEDERATION_HREF : route;
}

/** 按栏目地址匹配权限，忽略筛选参数。未知页面没有隐含权限。 */
export function workspacePermission(pathname: string): Permission | undefined {
  const path = pathname.split(/[?#]/, 1)[0].replace(/\/$/, "");
  if (path === "/merchant" || path === "/merchant/reviews" || path === "/merchant/touchpoints"
      || path === "/agents/experience-assistant" || path === "/agents/tap-member") return "store.view";
  if (path === "/merchant/stores" || path.startsWith("/merchant/stores/")) return "store.manage";
  if (path === "/merchant/federation") return "system.federation.manage";
  if (path === "/merchant/monitor" || calibrationPath.test(path)) return "monitor.view";
  if (path === "/agents/operation-diagnosis" || path.startsWith("/agents/operation-diagnosis/")) return "diagnosis.view";
  if (path === "/agents/review-reply") return "reviews.manage";
  if (path === "/agents/tap-video" || path === "/agents/content-workspace" ||
    path.startsWith("/agents/content-workspace/")) return "content.manage";
  return undefined;
}
