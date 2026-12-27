import { scopeCookie } from "@/domain/shop-scope";

export interface AccountUser {
  id: string;
  username: string;
  displayName: string;
}

export interface AuthResult {
  user: AccountUser;
  recoveryCode?: string;
}

/** 只接收已知页面的站内路径。先按浏览器规则规范化，避免反斜线、协议相对地址和路径穿越。 */
export function loginDestination(value?: string | string[]): string {
  const fallback = "/merchant";
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  try {
    const url = new URL(value, "https://plaza.invalid");
    if (url.origin !== "https://plaza.invalid" || !/^\/(merchant|agents|account)(\/|$)/.test(url.pathname)) return fallback;
    return url.pathname + url.search + url.hash;
  } catch { return fallback; }
}

/** 账号切换时只清理经营数据，保留顾客的访问、入会和匿名创作。 */
export function clearWorkspaceData(): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && /^(b1:|b2:|a2:cutout:merchant:|shop-edit:|monitor-layout:)/.test(key)) sessionStorage.removeItem(key);
    }
    document.cookie = scopeCookie + "=; Max-Age=0; Path=/; SameSite=Lax";
  } catch { /* 禁用站点存储时仍可退出。 */ }
  try { indexedDB.deleteDatabase("b1-pending-uploads"); } catch { /* IndexedDB 不可用。 */ }
}

export const accountChannel = "plaza-account";

export function notifyAccountChange(): void {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(accountChannel);
  channel.postMessage("refresh");
  channel.close();
}

export function redirectToLogin(): void {
  clearWorkspaceData();
  const { pathname, search, hash } = window.location;
  window.location.replace("/login?" + new URLSearchParams({ next: loginDestination(pathname + search + hash), expired: "1" }));
}

/** 所有凭据都在同源 POST 正文中传递，服务端错误之外不展示接口返回的原始内容。 */
export async function authRequest<T>(action: string, body?: object, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(20000);
  let response: Response;
  try {
    response = await fetch("/api/auth/" + action, {
      cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error("暂时无法连接服务，请检查网络后重试。");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && ["devices", "revoke", "password"].includes(action)) redirectToLogin();
    throw new Error(typeof data?.error === "string" ? data.error : "操作未完成，请稍后重试。");
  }
  if (data === null && response.status !== 204) throw new Error("服务返回异常，请稍后重试。");
  return data;
}
