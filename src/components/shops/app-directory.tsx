/** 按已开放的应用展示门店和登记点位，公开目录不记录到店访问。 */
import Link from "next/link";
import { ArrowUpRight, MapPin, ScanLine } from "lucide-react";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { videoHref } from "@/components/c1/navigation";
import type { ContentScope } from "@/domain/a2/content-scope";
import { SHOP_APPLICATIONS, type ShopApp, type ShopConfig } from "@/domain/shops";
import { ShopCover } from "./store-gallery";
import styles from "./app-directory.module.css";

const directory = {
  a1: { action: "写评价", hint: "选择这次到访的门店和点位。" },
  a2: { action: "AI 帮我出片", hint: "选择门店和点位，写下想法或交给 AI 自由创作。参考照片选填。" },
  a3: { action: "查看会员卡", hint: "选择门店和点位，加入会员或查看已保存的到店偏好。" },
  a5: { action: "和小禾聊聊", hint: "选择本店的接待点位。" },
};

/** 每个点位都有独立的应用入口，单点位也显示其真实名称。 */
export function ShopAppDirectory({ app, shops, workspaceEntry }: {
  app: ShopApp; shops: ShopConfig[]; workspaceEntry?: { shop?: string; contentScope?: ContentScope };
}) {
  const { name, path } = SHOP_APPLICATIONS[app];
  // 公开 A1 仍完整导航到原点位地址，保留原有来源识别。
  const PointLink = app === "a1" && !workspaceEntry ? "a" : Link;
  /** 仅已核验的经营目录使用账号内容范围，公开入口保持顾客地址。 */
  function pointHref(card: string): string {
    if (app === "a1" && !workspaceEntry) return "/t/" + encodeURIComponent(card) + path;
    if (app === "a2" && workspaceEntry?.contentScope === "merchant") {
      return videoHref("workspace", card, undefined, undefined, workspaceEntry.shop, "merchant");
    }
    return workspaceAppHref(app, workspaceEntry?.shop, card);
  }
  const { action, hint } = directory[app];
  return <div className="b-workspace-page">
    <header className={styles.header}><h1>{name}</h1>
      {shops.length > 0 && <p>{hint}</p>}
    </header>
    {shops.length === 0 ? <p className="b-panel p-6">暂无已开通{name}的门店。</p> :
      <div className={styles.grid}>
        {shops.map(shop => <article className={styles.card} key={shop.merchant.id}>
          <div className={styles.summary}>
            <ShopCover shopId={shop.merchant.id} photos={shop.photos}
              alt={shop.merchant.name + "封面"} className={styles.cover} />
            <div className={styles.identity}>
              <span className={styles.category}>{shop.merchant.categoryLabel}</span>
              <h2>{shop.merchant.name}</h2>
              {shop.merchant.address && <p><MapPin size={14} aria-hidden="true" />{shop.merchant.address}</p>}
            </div>
          </div>
          <ul className={styles.points}>{shop.cards.map(point =>
            <li key={point.cardId}><PointLink
              href={pointHref(point.cardId)}
              aria-label={`${shop.merchant.name} · ${point.pointLabel} · ${action}`}>
              <span className={styles.pointName}><ScanLine size={16} aria-hidden="true" />{point.pointLabel}</span>
              <span className={styles.action}>{action}<ArrowUpRight size={15} aria-hidden="true" /></span>
            </PointLink></li>)}</ul>
        </article>)}
      </div>}
  </div>;
}
