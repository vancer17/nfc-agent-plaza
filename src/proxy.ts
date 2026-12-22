/** 在工作台布局与子页并行渲染前保留站内登录回跳目标。此标头只用于导航，不能授予任何权限。 */
import { NextResponse, type NextRequest } from "next/server";
import { calibrationPath, federationReturn, workspacePermission } from "@/domain/workspace-access";

/** 顾客与工作台共用旧 HTTP 入口时，仅将经营页面的读取请求引导至已配置的 HTTPS 站点。 */
function workspaceRedirect(request: NextRequest): NextResponse | undefined {
  const source = process.env.MERCHANT_ORIGIN;
  if (!source || !URL.canParse(source) || !["GET", "HEAD"].includes(request.method)) return;
  const target = new URL(source);
  if (target.protocol !== "https:" || target.origin !== source || request.headers.get("host") === target.host) return;
  const { pathname, searchParams, search } = request.nextUrl;
  if (pathname === "/agents/experience-assistant" && searchParams.get("from") !== "workspace") return;
  if (pathname !== "/login" && pathname !== "/merchant/system" && !workspacePermission(pathname)) return;
  const entry = federationReturn(pathname + search);
  if (entry) return NextResponse.redirect(new URL(entry, target));
  target.pathname = pathname;
  target.search = calibrationPath.test(pathname) ? "" : search;
  if (pathname === "/login") {
    const next = searchParams.getAll("next");
    // 多个回跳地址无法判断来源，连同外层可能残留的邀请参数一起丢弃。
    if (next.length > 1) target.search = "";
    const path = next[0]?.split(/[?#]/, 1)[0];
    const safe = next.length === 1 && (calibrationPath.test(path) ? path : federationReturn(next[0]));
    if (safe) target.search = new URLSearchParams({ next: safe }).toString();
  }
  return NextResponse.redirect(target);
}

/** 只透传登记过的栏目与必要筛选条件，排除任意外链、跟踪参数和凭证。 */
export function proxy(request: NextRequest): NextResponse {
  const redirect = workspaceRedirect(request);
  if (redirect) return redirect;
  const headers = new Headers(request.headers);
  const { pathname, searchParams } = request.nextUrl;
  headers.delete("x-plaza-return");
  if (workspacePermission(pathname) || pathname === "/merchant/system") {
    const query = new URLSearchParams();
    for (const key of ["shop", "tab", "from", "card"]) {
      const values = searchParams.getAll(key);
      if (values.length === 1 && /^[A-Za-z0-9_-]{1,90}$/.test(values[0])) query.set(key, values[0]);
    }
    const entry = calibrationPath.test(pathname) ? pathname : federationReturn(pathname + request.nextUrl.search);
    headers.set("x-plaza-return", entry ?? pathname + (query.size ? "?" + query : ""));
  }
  return NextResponse.next({ request: { headers } });
}

/** 顾客入口、静态资源与直接 API 请求不经过工作台回跳处理。 */
export const config = { matcher: ["/login", "/merchant/:path*", "/agents/:path*", "/ops/camera-tasks/:shop/calibration/:task"] };
