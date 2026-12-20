/** 工作台的分组导航和窄屏抽屉。原生对话框负责焦点限制、返回焦点与 Escape 关闭。 */
"use client";

import Link, { type LinkProps } from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Menu, X } from "lucide-react";
import { Suspense, useEffect, useRef, useState, type JSX } from "react";
import { readSource, workspace as studio, workspaceLocation } from "@/components/c1/navigation";
import { A1_EXPERIENCE_HREF } from "@/domain/agent-catalog";
import { useLocalService } from "@/components/federation/navigation-sync";
import { isEnabled } from "@/domain/federation";
import { SHOP_APPLICATIONS } from "@/domain/shops";
import { accountHome, type AccountSummary, MERCHANT_ROUTES, workspaceGroups, workspaceAppHref, workspaceOverviewHref } from "./navigation-items";

const scopedRoutes = new Set<string>([
  MERCHANT_ROUTES.SYSTEM, MERCHANT_ROUTES.OVERVIEW, MERCHANT_ROUTES.MONITOR, MERCHANT_ROUTES.REVIEWS, MERCHANT_ROUTES.TOUCHPOINTS,
  "/agents/operation-diagnosis", "/agents/review-reply",
  ...Object.values(SHOP_APPLICATIONS).map(app => app.workspace),
]);
/** 无账号时保留原演示部署的栏目。 */
type NavigationProps = { account?: AccountSummary; onSelect?: () => void; overviewOnly?: boolean };
/** 从当前路由解析选中栏目，系统管理页使用 tab 独立定位。 */
type LinksProps = NavigationProps & { pathname: string; shop?: string; tab?: string };

function isStudio(pathname: string) {
  return pathname === studio || pathname.startsWith(studio + "/");
}

/** 从单店配置和统计页面切换经营视图时沿用当前门店。 */
export function WorkspaceNavigation(props: NavigationProps): JSX.Element {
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
function DashboardNavigation({ pathname, ...props }: LinksProps): JSX.Element {
  const query = useSearchParams();
  /** 不使用有歧义的重复查询参数。 */
  const single = (key: string): string | undefined => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
  if (pathname === MERCHANT_ROUTES.SYSTEM)
    return <NavigationLinks pathname={pathname} tab={single("tab")} {...props} />;
  let shop = single("shop");
  if (pathname === A1_EXPERIENCE_HREF && single("from") !== "workspace") shop = undefined;
  if (isStudio(pathname)) {
    const source = readSource({
      shop, card: single("card"), returnCard: single("returnCard"),
      from: single("from"), origin: single("origin"), contentScope: single("contentScope"),
    });
    shop = workspaceLocation(source).returnShop;
  }
  return <NavigationLinks pathname={pathname} shop={shop} {...props} />;
}

/** 导航高亮依据业务地址，门店范围仅用于有对应筛选器的页面。 */
function NavigationLinks({ pathname, shop: candidate, tab, onSelect, overviewOnly, account }: LinksProps): JSX.Element {
  const service = useLocalService();
  const viewer = account && service ? { ...account, federation: isEnabled(service.status) } : account;
  const shop = candidate && /^[a-zA-Z0-9_-]{1,90}$/.test(candidate) ? candidate : undefined;
  /** 监控栏目始终先选店，从单店预览转到其他经营栏目时仍保留门店范围。 */
  function scopedHref(href: string): LinkProps["href"] {
    if (href === MERCHANT_ROUTES.MONITOR) return href;
    if (href === MERCHANT_ROUTES.OVERVIEW) return workspaceOverviewHref(shop);
    if (href === A1_EXPERIENCE_HREF) return workspaceAppHref("a1", shop);
    return shop && scopedRoutes.has(href) ? { pathname: href, query: { shop } } : href;
  }

  if (overviewOnly) {
    const home = account ? accountHome(account) : MERCHANT_ROUTES.OVERVIEW;
    return <Link href={scopedHref(home)} title={home === MERCHANT_ROUTES.OVERVIEW ? "返回经营总览" : "返回工作台"}
      className="b-workspace-brand-label inline-flex min-h-11 items-center hover:underline">工作台</Link>;
  }
  return (
    <nav aria-label="工作台导航" className="b-workspace-nav">
      {workspaceGroups(viewer).map(/** 仅显示当前账号可访问的栏目。 */ (group): JSX.Element => (
        <section key={group.label} aria-label={group.label}>
          <p className="b-nav-group-label">{group.label}</p>
          <ul>
            {group.items.map(/** 按业务路由或管理栏目标识高亮。 */ ({ href, label, icon: Icon }): JSX.Element => (
              <li key={href}>
                <Link
                  href={scopedHref(href)}
                  prefetch={href === MERCHANT_ROUTES.FEDERATION ? false : undefined}
                  replace={href === MERCHANT_ROUTES.MONITOR && pathname === href}
                  className="b-workspace-nav-link"
                  aria-current={pathname === MERCHANT_ROUTES.SYSTEM
                    ? (href === pathname + "?tab=" + tab ? "page" : undefined)
                    : (pathname === href || (href !== "/merchant" && pathname.startsWith(href + "/"))) ? "page" : undefined}
                  onNavigate={onSelect}
                >
                  <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                  {label}
                  {href === MERCHANT_ROUTES.FEDERATION &&
                    <span aria-hidden="true" className="ml-auto rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">试验性</span>}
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
export function WorkspaceDrawer({ account }: { account?: AccountSummary }): JSX.Element {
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
          <WorkspaceNavigation account={account} onSelect={close} />
        </div>
      </dialog>
    </div>
  );
}
