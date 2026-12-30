/** 工作台的分组导航和窄屏抽屉。原生对话框负责焦点限制、返回焦点与 Escape 关闭。 */
"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Menu, X } from "lucide-react";
import { Fragment, Suspense, useEffect, useRef, useState, type ReactElement } from "react";
import { readSource, workspace as studio, workspaceLocation } from "@/components/c1/navigation";
import { A1_EXPERIENCE_HREF, factoryPath } from "@/domain/agent-catalog";
import { SHOP_APPLICATIONS } from "@/domain/shops";
import { MERCHANT_ROUTES, workspaceGroups, workspaceAppHref, workspaceOverviewHref } from "./navigation-items";
import { ProjectLinks } from "@/components/app-factory/project-links";
import { switchHash, useFactoryHash } from "@/components/app-factory/navigation";
import { scopeCookie } from "@/domain/shop-scope";

const aggregateRoutes = new Set<string>([
  MERCHANT_ROUTES.OVERVIEW, MERCHANT_ROUTES.MONITOR, MERCHANT_ROUTES.REVIEWS, MERCHANT_ROUTES.TOUCHPOINTS,
  "/agents/operation-diagnosis", factoryPath,
]);
const replyPath = "/agents/review-reply";
const scopedRoutes = new Set<string>([
  ...aggregateRoutes, replyPath,
  ...Object.values(SHOP_APPLICATIONS).map(app => app.workspace),
]);
type NavigationProps = { factory?: boolean; onSelect?: () => void; overviewOnly?: boolean };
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

/** 待审核角标按当前可见的导航及经营范围读取。失败时隐藏，切换经营范围时取消旧请求。 */
function PendingReplies({ query, drawer }: { query: string; drawer: boolean }): ReactElement | null {
  const [count, setCount] = useState(0);
  useEffect(/** 抽屉按打开时加载，桌面导航只在可见时请求。 */ () => {
    const desktop = drawer ? undefined : window.matchMedia?.("(min-width: 1024px)");
    let pending: AbortController | undefined;
    /** 旧响应即使晚到也不会覆盖新计数。 */
    async function read(): Promise<void> {
      pending?.abort();
      if (document.hidden || desktop?.matches === false) return;
      const request = new AbortController();
      pending = request;
      try {
        const response = await fetch("/api/b2/pending-count" + query, {
          cache: "no-store", signal: AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
        });
        const value: unknown = response.ok ? (await response.json()).count : 0;
        if (!request.signal.aborted) setCount(typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0);
      } catch {
        if (!request.signal.aborted) setCount(0);
      }
    }
    /** 切回页面、审批操作完成或布局切换后重读经营数据。 */
    function refresh(): void { void read(); }
    refresh();
    desktop?.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("b2:tasks-changed", refresh);
    return /** 关闭抽屉或离开当前范围时释放请求和监听。 */ () => {
      pending?.abort();
      desktop?.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("b2:tasks-changed", refresh);
    };
  }, [query, drawer]);
  if (!count) return null;
  return <span role="status" aria-label={count + " 条回复待审核"} title={count + " 条回复待审核"}
    className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-blue-600 px-1.5 text-xs font-semibold text-white">
    {count > 99 ? "99+" : count}
  </span>;
}

/** 导航高亮依据业务地址，门店范围仅用于有对应筛选器的页面。 */
function NavigationLinks({ pathname, shop: candidate, all, onSelect, overviewOnly, factory }: LinksProps): ReactElement {
  const shop = candidate && /^[a-zA-Z0-9_-]{1,90}$/.test(candidate) ? candidate : undefined;
  // 经营页未指定筛选时，服务端与页面共用上次记住的门店。无范围栏目展示经营者总数。
  const route = useFactoryHash();
  const current = pathname===factoryPath ? route : null;
  const inApp = current?.endsWith("/live");
  const countQuery = shop ? "?shop=" + encodeURIComponent(shop) : all || !aggregateRoutes.has(pathname) ? "?scope=all" : "";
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
      {workspaceGroups(factory).map(/** 在经营管理前插入已启用的自建应用。 */ (group,index) => (
        <Fragment key={group.label}>
        {index===1 && factory && <ProjectLinks key={shop || "all"} shop={shop} current={current} onSelect={onSelect}/>}
        <section aria-label={group.label}>
          <p className="b-nav-group-label">{group.label}</p>
          <ul>
            {group.items.map(/** 仅评价回复入口读取待审核数量。 */ ({ href, label, icon: Icon }) => (
              <li key={href}>
                <Link
                  href={scopedHref(href)}
                  aria-label={href === replyPath ? label : undefined}
                  className="b-workspace-nav-link"
                  aria-current={!(href===factoryPath && inApp) && (pathname === href || (href !== "/merchant" && pathname.startsWith(href + "/"))) ? "page" : undefined}
                  onNavigate={href===factoryPath && pathname===factoryPath
                    ? /** 当前工厂内仅清除选择，避免重复导航到相同路由。 */ (event): void => {
                      event.preventDefault(); switchHash(""); onSelect?.();
                    } : onSelect}
                >
                  <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                  {label}
                  {href === replyPath && <PendingReplies key={pathname + countQuery} query={countQuery} drawer={Boolean(onSelect)} />}
                </Link>
              </li>
            ))}
          </ul>
        </section>
        </Fragment>
      ))}
    </nav>
  );
}

/** 小屏幕以单一抽屉提供全部栏目；切换到桌面宽度时释放模态焦点。 */
export function WorkspaceDrawer({ factory }: { factory?: boolean }) {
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
          {open && <WorkspaceNavigation factory={factory} onSelect={close} />}
        </div>
      </dialog>
    </div>
  );
}
