/** 顾客门店主页与草稿预览。服务入口按来源派生，项目仅投影供顾客浏览的资料。 */
import type { ReactElement } from "react";
import Link from "next/link";
import { Clapperboard, CreditCard, ChevronRight, Clock3, Headset, MessageSquareText, ScanLine } from "lucide-react";
import { isShopAppOpen, SHOP_APPLICATIONS, type ShopApp, type ShopConfig } from "@/domain/shops";
import { StorefrontAlbumSection, StorefrontCatalog } from "./storefront-sections";
import { StorefrontHero } from "./storefront-hero";
import { StoreSectionNav } from "./storefront-nav";
import styles from "./storefront.module.css";

/** 顾客入口、商家体验和预览共享的主页输入。 */
type StorefrontProps = {
  shop: Pick<ShopConfig, "merchant" | "version" | "status" | "enabledApps" | "items" | "photos">;
  card: (Pick<ShopConfig["cards"][number], "cardId" | "pointLabel"> & Partial<Pick<ShopConfig["cards"][number], "pointType">>) | null;
  basePath?: string;
  serviceHrefs?: Record<ShopApp, string>;
  preview?: boolean;
};

/** 默认展示三行手机项目，超出时开放分类、展开及跨栏目导航。 */
const catalogLimit = 6;
/** 单段短简介直接跟随资料展示，较长或分段的介绍保留独立栏目。 */
const introductionLimit = 60;

/** 已开通到店服务的展示顺序。 */
const services = [
  /** 到店评价。 */
  { app: "a1", label: "写到店评价", Icon: MessageSquareText },
  /** AI 出片。 */
  { app: "a2", label: "AI 帮我出片", Icon: Clapperboard },
  /** 会员登记。 */
  { app: "a3", label: "加入本店会员", Icon: CreditCard },
  /** 门店 AI 店长接待。 */
  { app: "a5", label: "和小禾聊聊", Icon: Headset },
] as const;

/** 先按门店可见性拆分照片，再生成与实际栏目一致的锚点和内容。 */
export function Storefront({ shop, card, basePath, serviceHrefs, preview = false }: StorefrontProps): ReactElement {
  const { merchant } = shop;
  const actions = services.filter(/** 草稿预览按当前勾选项展示。 */ ({ app }) =>
    preview ? shop.enabledApps.includes(app) : isShopAppOpen(shop, app));
  const isPublic = preview || shop.status === "active";
  const items = isPublic ? shop.items.map(/** 仅保留顾客端项目显示字段。 */ ({ id, name, type, typeLabel, mainPhotoId }) =>
    ({ id, name, type, typeLabel, mainPhotoId })) : [];
  const entryPath = basePath ?? (card?.cardId ? "/t/" + card.cardId : undefined);
  const pointLabel = card?.pointType === "online" ? "" : card?.pointLabel ?? "";
  const itemIds = new Set(items.map(/** 排除已移除项目的照片。 */ item => item.id));
  const visiblePhotos = isPublic ? shop.photos.filter(/** 隐藏照片不参与预览或公开展示。 */ photo => photo.visible) : [];
  const storePhotos = visiblePhotos.filter(/** 仅门店照片进入封面和相册。 */ photo => photo.itemId === null);
  const itemPhotos = visiblePhotos.filter(/** 项目照片仅提供给所属项目。 */ photo =>
    photo.itemId !== null && itemIds.has(photo.itemId));
  const { businessHours, address, description, mapPin } = merchant;
  const longName = merchant.name.length > 22;
  const longPoint = pointLabel.length > 16;
  const longHours = businessHours.trim().length > 26 || businessHours.includes("\n");
  const longAddress = address.trim().length > 30 || address.includes("\n");
  const introduction = description.trim();
  const longIntroduction = introduction.length > introductionLimit || introduction.includes("\n");
  const hasDetails = longIntroduction || longName || longPoint || longHours || longAddress;
  const prefix = preview ? "preview-store" : "store";
  const catalogId = prefix + "-catalog";
  const albumId = prefix + "-album";
  const hasAlbum = storePhotos.length > 1;
  const detailsId = prefix + "-details";
  const sections = [
    ...(items.length ? [{ id: catalogId, label: "本店项目" }] : []),
    ...(hasAlbum ? [{ id: albumId, label: "门店相册" }] : []),
    ...(hasDetails ? [{ id: detailsId, label: "门店信息" }] : []),
  ];
  const showNavigation = sections.length > 1 && (hasDetails || items.length > catalogLimit);
  const Title = preview ? "h2" : "h1";

  return (
    <div className={styles.storefront}>
      <div className={styles.content}>
        <StorefrontHero key={merchant.id + "/" + shop.version} name={merchant.name} shopId={merchant.id}
          cardId={card?.cardId} preview={preview} hasPin={Boolean(mapPin)}
          draftPin={preview && mapPin ? { lat: mapPin.lat, lng: mapPin.lng, crs: mapPin.crs, source: mapPin.source } : undefined}
          address={address} longAddress={longAddress} detailsId={detailsId}
          photos={storePhotos}
          identity={<><div className={styles.identity}>
            <Title className={styles.name}>{longName
              ? <a href={"#" + detailsId} className={styles.fullNameLink}><span>{merchant.name}</span><ChevronRight size={18} aria-hidden="true" /></a>
              : merchant.name}</Title>
            <span className={styles.category}>{merchant.categoryLabel}</span>
          </div>
          {introduction && !longIntroduction && <p className={styles.introduction}>{introduction}</p>}
          {pointLabel && <div className={styles.point}>
            <ScanLine size={16} aria-hidden="true" />
            {longPoint ? <a href={"#" + detailsId} className={styles.pointLink}><span>当前点位 · {pointLabel}</span><ChevronRight size={13} aria-hidden="true" /></a>
              : <span>当前点位 · {pointLabel}</span>}
          </div>}</>}
          hours={businessHours.trim() ? <div>
            <dt><Clock3 size={16} aria-hidden="true" />营业时间</dt>
            <dd>{longHours ? <a href={"#" + detailsId}><span>{businessHours}</span><ChevronRight size={14} aria-hidden="true" /></a> : businessHours}</dd>
          </div> : null}
          actions={actions.length > 0 && <section className={styles.services} aria-label="到店服务">
            <h2>到店服务</h2>
            <div className={styles.actions}>
              {actions.map(/** 预览仅显示服务，正式页面保留入口来源。 */ ({ app, label, Icon }) => {
                const href = serviceHrefs?.[app] ?? (entryPath && entryPath + SHOP_APPLICATIONS[app].path);
                const contents = <><span className={styles.tile} data-app={app}>
                  <Icon size={24} strokeWidth={1.85} aria-hidden="true" />
                </span>{label}</>;
                return preview || !href
                  ? <button type="button" key={app} disabled>{contents}</button>
                  : <Link key={app} href={href}>{contents}</Link>;
              })}
            </div>
          </section>}
        />
        {showNavigation && <StoreSectionNav sections={sections} label="本店栏目" className={styles.sectionNav} />}
        {items.length > 0 && <StorefrontCatalog id={catalogId} shopId={merchant.id} items={items}
          limit={catalogLimit} photos={itemPhotos} preview={preview} />}
        {hasAlbum && <StorefrontAlbumSection id={albumId} shopId={merchant.id} photos={storePhotos} preview={preview} />}
        {hasDetails && <section className={styles.details} id={detailsId} aria-labelledby={detailsId + "-title"}>
          <h2 id={detailsId + "-title"}>门店信息</h2>
          {longIntroduction && <p>{introduction}</p>}
          {(longName || longPoint || longHours || longAddress) && <dl className={styles.fullFacts}>
            {longName && <div><dt>门店名称</dt><dd>{merchant.name}</dd></div>}
            {longPoint && <div><dt>当前点位</dt><dd>{pointLabel}</dd></div>}
            {longHours && <div><dt>营业时间</dt><dd>{businessHours}</dd></div>}
            {longAddress && <div><dt>门店地址</dt><dd>{address}</dd></div>}
          </dl>}
        </section>}
      </div>
    </div>
  );
}
