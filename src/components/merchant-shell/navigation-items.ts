/** 工作台两个分组的栏目与业务地址。体验入口来自首页的 Agent 目录。 */
import { Cctv, Gauge, MessageSquareText, Nfc, Store, type LucideIcon } from "lucide-react";
import { agentCatalog, AGENT_STATUS } from "@/domain/agent-catalog";
import { SHOP_APPLICATIONS, type ShopApp } from "@/domain/shops";
import { AGENT_ICONS } from "@/components/agent-market/agent-icons";

/** 商家经营页地址。 */
export const MERCHANT_ROUTES = {
  STORES: "/merchant/stores",
  OVERVIEW: "/merchant",
  /** 门店监控只供经营端查看。 */
  MONITOR: "/merchant/monitor",
  REVIEWS: "/merchant/reviews",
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

/** 桌面侧栏与移动抽屉共用的分组及顺序。 */
export const workspaceGroups = (factory = false): ReadonlyArray<{
  label: string;
  items: readonly WorkspaceItem[];
}> => [
  {
    label: "Agent 应用",
    items: agentCatalog(factory).flatMap(/** 只展示已接入的应用。 */ (agent): WorkspaceItem[] => {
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
      { label: "顾客反馈", href: MERCHANT_ROUTES.REVIEWS, icon: MessageSquareText },
      { label: "数据触点", href: MERCHANT_ROUTES.TOUCHPOINTS, icon: Nfc },
    ],
  },
];
