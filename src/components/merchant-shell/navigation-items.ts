/** 工作台栏目、权限展示与登录后的默认落点。业务权限由服务端独立核对。 */
import { Cctv, Gauge, Network, Server, ListChecks, MessageSquareText, MonitorSmartphone, Nfc, ShieldCheck, Store, Users, type LucideIcon } from "lucide-react";
import { AGENT_CATALOG, AGENT_STATUS } from "@/domain/agent-catalog";
import { SHOP_APPLICATIONS, type ShopApp } from "@/domain/shops";
import { workspacePermission } from "@/domain/workspace-access";
import { can, type AccountIdentity, type Permission } from "@/domain/account";
import { AGENT_ICONS } from "@/components/agent-market/agent-icons";

/** 商家经营页地址。 */
export const MERCHANT_ROUTES = {
  /** 门店资料管理。 */
  STORES: "/merchant/stores",
  /** 单店监控入口，实况和热度由独立授权控制。 */
  MONITOR: "/merchant/monitor",
  /** 仅管理员可见的单向协作目录。 */
  FEDERATION: "/merchant/federation",
  /** 登录用户的个人中心及获准的管理栏目。 */
  SYSTEM: "/merchant/system",
  /** 经营总览。 */
  OVERVIEW: "/merchant",
  /** 顾客反馈。 */
  REVIEWS: "/merchant/reviews",
  /** 数据触点。 */
  TOUCHPOINTS: "/merchant/touchpoints",
} as const;

/** 顶栏、侧栏和应用页均只向经营总览传递门店筛选。 */
export function workspaceOverviewHref(shop?: string) {
  return MERCHANT_ROUTES.OVERVIEW + (shop ? "?" + new URLSearchParams({ shop }) : "");
}

/** 评价目录需要区分工作台与公开入口。出片和入会沿用原工作台地址。 */
export function workspaceAppHref(app: ShopApp, shop?: string, card?: string, job?: string) {
  const query = new URLSearchParams();
  if (app === "a1") query.set("from", "workspace");
  if (shop) query.set("shop", shop);
  if (card) query.set("card", card);
  if (app === "a2" && job) query.set("job", job);
  return SHOP_APPLICATIONS[app].workspace + (query.size ? "?" + query : "");
}

/** 可从工作台访问的栏目。 */
interface WorkspaceItem {
  label: string;
  href: string;
  icon: LucideIcon;
}

/** 导航只需显示名、角色与菜单权限，不下发令牌、账号归属及摄像头清单。 */
export type AccountSummary = Pick<AccountIdentity, "username" | "role" | "permissions" | "sessionId"> & { federation?: boolean };

/** 工作台侧栏按业务划分的菜单列表。 */
interface WorkspaceGroup {
  label: string;
  items: readonly WorkspaceItem[];
}

/** 桌面侧栏与移动抽屉共用的分组及顺序。 */
const WORKSPACE_GROUPS: readonly WorkspaceGroup[] = [
  {
    label: "Agent 应用",
    items: AGENT_CATALOG.flatMap(/** 已上线的应用才进入工作台。 */ (agent): WorkspaceItem[] => {
      if (agent.status !== AGENT_STATUS.AVAILABLE || !agent.entryHref) return [];
      return [{
        label: agent.name.replace(/^[A-Z]\d+\s+/, ""),
        href: agent.entryHref,
        icon: AGENT_ICONS[agent.iconKey],
      }];
    }),
  },
  {
    label: "经营管理",
    items: [
      { label: "经营总览", href: MERCHANT_ROUTES.OVERVIEW, icon: Gauge },
      { label: "门店管理", href: MERCHANT_ROUTES.STORES, icon: Store },
      { label: "门店监控", href: MERCHANT_ROUTES.MONITOR, icon: Cctv },
      { label: "门店互联", href: MERCHANT_ROUTES.FEDERATION, icon: Network },
      { label: "顾客反馈", href: MERCHANT_ROUTES.REVIEWS, icon: MessageSquareText },
      { label: "数据触点", href: MERCHANT_ROUTES.TOUCHPOINTS, icon: Nfc },
    ],
  },
];

/** 个人设置从用户菜单进入，管理栏目由角色和细分权限决定。 */
export type SystemTab = "profile" | "users" | "roles" | "terminals" | "audit" | "services";

/** 工作台系统栏目及相应准入要求，页面加载时重复核对所选栏目的可见性。 */
interface SystemSection extends WorkspaceItem {
  tab: SystemTab;
  permission: Permission;
}

/** 保留可分享的栏目地址，避免不同门店参数进入系统管理。 */
export function systemHref(tab: SystemTab): string {
  return MERCHANT_ROUTES.SYSTEM + "?tab=" + tab;
}

/** 形成供标题、导航及权限判断共用的系统栏目定义。 */
function section(tab: SystemTab, label: string, icon: LucideIcon, permission: Permission): SystemSection {
  return { tab, label, icon, permission, href: systemHref(tab) };
}

/** 系统功能按账户、权限、终端和审计分组，各栏均要求独立的管理权限。 */
const management = [
  section("users", "用户管理", Users, "system.user.manage"),
  section("roles", "角色权限", ShieldCheck, "system.user.manage"),
  section("terminals", "终端管理", MonitorSmartphone, "system.terminal.manage"),
  section("services", "服务管理", Server, "system.federation.manage"),
  section("audit", "操作日志", ListChecks, "system.audit.view"),
];

/** 筛选当前身份获准使用的系统操作。 */
export function systemSections(account: AccountSummary): SystemSection[] {
  return management.filter(
    /** 管理员负责当前主体下的全部管理工作。 */
    ({ permission }): boolean => can(account, permission),
  );
}

/** 通过与路由守卫相同的路径映射裁剪菜单。未登录的演示部署沿用原菜单。 */
export function workspaceGroups(account?: AccountSummary): readonly WorkspaceGroup[] {
  const groups = WORKSPACE_GROUPS.flatMap(
    /** 不展示无授权入口的分组。 */
    ({ label, items }): WorkspaceGroup[] => {
      const visible = items.filter(
        /** 新增业务路由要先登记所需权限。 */
        ({ href }): boolean => {
          if (href === MERCHANT_ROUTES.FEDERATION && !account?.federation) return false;
          if (!account) return true;
          const permission = workspacePermission(href);
          return !!permission && can(account, permission);
        },
      );
      return visible.length ? [{ label, items: visible }] : [];
    },
  );
  const items = account ? systemSections(account) : [];
  if (items.length) groups.push({ label: "系统管理", items });
  return groups;
}

/** 获准总览时保持原落点，值班账号优先进入监控，未授予经营功能时仍能管理个人密码。 */
export function accountHome(account: AccountSummary): string {
  if (can(account, "store.view")) return MERCHANT_ROUTES.OVERVIEW;
  if (can(account, "monitor.view")) return MERCHANT_ROUTES.MONITOR;
  return workspaceGroups(account)[0]?.items[0]?.href ?? systemHref("profile");
}
