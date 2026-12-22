/**
 * 工作台账号页面的同源请求与跨标签通知。会话凭据由服务端写入 HttpOnly Cookie。
 * 浏览器不保存口令、初始化凭证或离线恢复码。
 */
import { can, type AccountDashboard, type AccountProfile, type AccountUser } from "@/domain/account";
import { calibrationPath, federationReturn, workspacePermission } from "@/domain/workspace-access";
import { accountHome, MERCHANT_ROUTES, systemSections } from "@/components/merchant-shell/navigation-items";
import { clearWorkspaceStorage } from "./workspace-storage";

/** 成功的管理请求仅确认提交，资料与权限一律重新读取。 */
type Done = { ok: true };
/** 初始化与找回成功后只返回一次的离线恢复凭据。 */
type Recovery = { account: AccountProfile; recoveryCode: string };
/** 登录及工作台管理表单的请求与响应约束。 */
interface Actions {
  status: [undefined, { initialized: boolean; setupReady?: boolean; account: AccountProfile | null }];
  dashboard: [undefined, AccountDashboard];
  login: [{ username: string; password: string; trusted: boolean }, { account: AccountProfile }];
  bootstrap: [{ code: string }, Done];
  setup: [{ username: string; password: string; code?: string }, Recovery];
  recover: [{ username: string; password: string; code: string }, Recovery];
  logout: [Record<string, never>, Done];
  password: [{ currentPassword: string; password: string }, Done];
  save: [Omit<AccountUser, "id" | "founder" | "limitedCameras"> & { id?: string; password?: string; currentPassword?: string }, Done];
  delete: [{ id: string; currentPassword?: string }, Done];
  revoke: [{ id: string }, Done];
}

/** 始终禁用缓存与重定向。外层只向用户展示业务接口的错误信息。 */
export async function accountRequest<T extends keyof Actions>(
  action: T, data: Actions[T][0], signal?: AbortSignal,
): Promise<Actions[T][1]> {
  const timeout = AbortSignal.timeout(15000);
  const result = await fetch("/api/account/" + action, {
    method: data ? "POST" : "GET",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: data ? { "Content-Type": "application/json" } : undefined,
    body: data ? JSON.stringify(data) : undefined,
  });
  if (result.status === 401 && action !== "login" && action !== "setup" && action !== "recover" && !signal?.aborted)
    signedOut();
  if (!result.ok) {
    const payload: unknown = await result.json().catch(/** 拦截代理产生的非业务响应。 */ (): null => null);
    if (payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string")
      throw new AccountError(payload.error, result.status);
    throw new AccountError("暂时无法访问账户服务，请稍后重试。");
  }
  return result.json();
}

/** 区分可公开展示的账号操作反馈与底层网络异常。 */
class AccountError extends Error {
  /** 仅保留公开错误与接口状态。 */
  constructor(message: string, readonly status?: number) { super(message); }
}

/** 由服务端按真实变更决定是否进入管理员复核。 */
export function needsPassword(error: unknown): boolean {
  return error instanceof AccountError && error.status === 428;
}

/** 不将异常栈、服务地址或页面内容透传给使用者。 */
export function notice(error: unknown): string {
  return error instanceof AccountError ? error.message : "暂时无法连接账户服务，请检查网络后重试。";
}

/** 限制跳转到本站已登记且当前身份有权访问的工作台页面，拒绝外部和跨店回跳。 */
export function nextPage(account: AccountProfile, next?: string): string {
  const home = accountHome(account);
  if (!next || !next.startsWith("/") || /[\\\t\r\n]/.test(next) || next.startsWith("//")) return home;
  const target = new URL(next, "https://workspace.invalid");
  if (target.origin !== "https://workspace.invalid" || target.pathname.startsWith("//")) return home;
  const task = calibrationPath.exec(target.pathname);
  if (task) return can(account, "monitor.view", task[1]) ? target.pathname : home;
  const entry = federationReturn(target.pathname + target.search);
  if (entry) {
    if (target.searchParams.getAll("tab").length > 1 || !can(account, "system.federation.manage")) return home;
    return entry;
  }
  if (target.pathname === MERCHANT_ROUTES.SYSTEM) {
    const tabs = target.searchParams.getAll("tab");
    if (tabs.length > 1 || (tabs[0] && tabs[0] !== "profile" && !systemSections(account).some(
      /** 切换身份后不自动返回未获准的管理页面。 */
      (section): boolean => section.tab === tabs[0],
    ))) return home;
  } else {
    const required = workspacePermission(target.pathname);
    if (!required || !can(account, required)) return home;
  }
  const stores = target.searchParams.getAll("shop");
  const pathShop = target.pathname.match(/^\/merchant\/stores\/([^/]+)/)?.[1];
  if (stores.length > 1 || (stores.length && pathShop && stores[0] !== pathShop)) return home;
  const shop = pathShop ?? stores[0];
  if (shop && account.shopIds && !account.shopIds.includes(shop)) return home;
  return target.pathname + target.search;
}

/** 只通知会话可能已变动，其他标签独立向服务器核验。 */
export function notifyAccount(): void {
  clearWorkspaceStorage();
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel("plaza-account");
  channel.postMessage("changed");
  channel.close();
}

/** 成功注销或更换密码后硬导航，丢弃工作台已加载的用户资料。 */
export function signedOut(): void {
  notifyAccount();
  window.location.replace("/login");
}
