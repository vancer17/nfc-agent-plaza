/** 工作台的分组导航和窄屏抽屉。原生对话框负责焦点限制、返回焦点与 Escape 关闭。 */
"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Menu, X } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { readSource, workspace as studio, workspaceLocation } from "@/components/c1/navigation";
import { A1_EXPERIENCE_HREF } from "@/domain/agent-catalog";
import { SHOP_APPLICATIONS } from "@/domain/shops";
import { MERCHANT_ROUTES, WORKSPACE_GROUPS, workspaceAppHref, workspaceOverviewHref } from "./navigation-items";
import { scopeCookie } from "@/domain/shop-scope";

const aggregateRoutes = new Set<string>([
  MERCHANT_ROUTES.OVERVIEW, MERCHANT_ROUTES.MONITOR, MERCHANT_ROUTES.REVIEWS, MERCHANT_ROUTES.TOUCHPOINTS,
  "/agents/operation-diagnosis",
]);
const scopedRoutes = new Set<string>([
  ...aggregateRoutes, "/agents/review-reply",
  ...Object.values(SHOP_APPLICATIONS).map(app => app.workspace),
]);
type NavigationProps = { onSelect?: () => void; overviewOnly?: boolean };
type LinksProps = NavigationProps & { pathname: string; shop?: string; all?: boolean };

function isStudio(pathname: string) {
  return pathname === studio || pathname.startsWith(studio + "/");
}

/** 从单店配置和统计页面切换经营视图时沿用当前门店。 */
export function WorkspaceNavigation(props: NavigationProps) {
  const pathname = usePathname();
  if (scopedRoutes.has(pathname) || isStudio(pathname)) {
    // 查询参数尚未就绪时，不能先渲染会丢失当前门店筛选的可点击入口。
    return <Suspense fallback={null}>
      <DashboardNavigation pathname={pathname} {...props} />
    </Suspense>;
  }
  const shop = pathname.startsWith(MERCHANT_ROUTES.STORES + "/") ? pathname.split("/")[3] : undefined;
  return <NavigationLinks pathname={pathname} shop={shop} {...props} />;
}

/** 带门店范围的页面按请求渲染，切换应用时保留当前经营者选择。 */
function DashboardNavigation({ pathname, ...props }: LinksProps) {
  const query = useSearchParams();
  const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
  const all = aggregateRoutes.has(pathname) && single("scope") === "all" && !query.has("shop");
  let shop = query.has("scope") && aggregateRoutes.has(pathname) ? undefined : single("shop");
  if (pathname === A1_EXPERIENCE_HREF && single("from") !== "workspace") shop = undefined;
  if (isStudio(pathname)) {
    const source = readSource({
      shop, card: single("card"), returnCard: single("returnCard"),
      from: single("from"), origin: single("origin"), contentScope: single("contentScope"),
    });
    shop = workspaceLocation(source).returnShop;
  }
  return <NavigationLinks pathname={pathname} shop={shop} all={all} {...props} />;
}

/** 导航高亮依据业务地址，门店范围仅用于有对应筛选器的页面。 */
function NavigationLinks({ pathname, shop: candidate, all, onSelect, overviewOnly }: LinksProps) {
  const shop = candidate && /^[a-zA-Z0-9_-]{1,90}$/.test(candidate) ? candidate : undefined;
  useEffect(() => {
    if (onSelect || overviewOnly || (!shop && !all)) return;
    const value = shop ? "shop-" + encodeURIComponent(shop) : "all";
    try { document.cookie = scopeCookie + "=" + value + "; Path=/; SameSite=Lax"; }
    catch { /* 禁用 Cookie 时仍使用显式地址。 */ }
  }, [shop, all, onSelect, overviewOnly]);
  function scopedHref(href: string) {
    if (all && aggregateRoutes.has(href)) return { pathname: href, query: { scope: "all" } };
    if (href === MERCHANT_ROUTES.OVERVIEW) return workspaceOverviewHref(shop);
    if (href === A1_EXPERIENCE_HREF) return workspaceAppHref("a1", shop);
    return shop && scopedRoutes.has(href) ? { pathname: href, query: { shop } } : href;
  }

  if (overviewOnly) {
    return <Link href={scopedHref(MERCHANT_ROUTES.OVERVIEW)} title="返回经营总览"
      className="b-workspace-brand-label inline-flex min-h-11 items-center hover:underline">工作台</Link>;
  }
  return (
    <nav aria-label="工作台导航" className="b-workspace-nav">
      {WORKSPACE_GROUPS.map((group) => (
        <section key={group.label} aria-label={group.label}>
          <p className="b-nav-group-label">{group.label}</p>
          <ul>
            {group.items.map(({ href, label, icon: Icon }) => (
              <li key={href}>
                <Link
                  href={scopedHref(href)}
                  className="b-workspace-nav-link"
                  aria-current={(pathname === href || (href !== "/merchant" && pathname.startsWith(href + "/"))) ? "page" : undefined}
                  onNavigate={onSelect}
                >
                  <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </nav>
  );
}

/** 小屏幕以单一抽屉提供全部栏目；切换到桌面宽度时释放模态焦点。 */
export function WorkspaceDrawer() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const desktop = window.matchMedia("(min-width: 1024px)");
    function closeOnDesktop(): void {
      if (desktop.matches) dialog.current?.close();
    }
    window.addEventListener("popstate", close);
    desktop.addEventListener("change", closeOnDesktop);
    return () => {
      window.removeEventListener("popstate", close);
      desktop.removeEventListener("change", closeOnDesktop);
    };
  }, [open]);

  /** 选择栏目或点击遮罩后关闭原生抽屉。 */
  function close(): void {
    dialog.current?.close();
  }

  return (
    <div className="b-mobile-menu">
      <button type="button" className="b-icon-button" aria-label="打开工作台导航"
        aria-expanded={open} aria-haspopup="dialog" aria-controls="workspace-drawer"
        onClick={() => { dialog.current?.showModal(); setOpen(true); }}>
        <Menu size={19} aria-hidden="true" />
      </button>
      <dialog ref={dialog} id="workspace-drawer" aria-label="工作台菜单"
        className="b-workspace-drawer" onClose={() => setOpen(false)}
        onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
        <div className="b-drawer-sheet">
          <div className="b-drawer-heading">
            <strong>工作台</strong>
            <button type="button" className="b-icon-button" onClick={close} aria-label="关闭工作台导航">
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <WorkspaceNavigation onSelect={close} />
        </div>
      </dialog>
    </div>
  );
}
