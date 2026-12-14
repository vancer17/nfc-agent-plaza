import Link from "next/link";
import { Clapperboard, CreditCard, ChevronRight, Clock3, MessageSquareText, ScanLine } from "lucide-react";
import { isShopAppOpen, SHOP_APPLICATIONS, type ShopApp, type ShopConfig } from "@/domain/shops";
import { StorefrontCatalog } from "./storefront-sections";
import { StorefrontHero } from "./storefront-hero";
import { StorefrontNav } from "./storefront-nav";
import styles from "./storefront.module.css";

type StorefrontProps = {
  shop: Pick<ShopConfig, "merchant" | "version" | "status" | "enabledApps" | "items" | "photos">;
  card: (Pick<ShopConfig["cards"][number], "cardId" | "pointLabel"> & Partial<Pick<ShopConfig["cards"][number], "pointType">>) | null;
  basePath?: string;
  serviceHrefs?: Record<ShopApp, string>;
  preview?: boolean;
};

const services = [
  { app: "a1", label: "写到店评价", Icon: MessageSquareText },
  { app: "a2", label: "AI 帮我出片", Icon: Clapperboard },
  { app: "a3", label: "加入本店会员", Icon: CreditCard },
] as const;

export function Storefront({ shop, card, basePath, serviceHrefs, preview = false }: StorefrontProps) {
  const { merchant } = shop;
  const actions = services.filter(({ app }) => preview ? shop.enabledApps.includes(app) : isShopAppOpen(shop, app));
  const isPublic = preview || shop.status === "active";
  const items = isPublic ? shop.items.map(({ id, name, type }) => ({ id, name, type })) : [];
  const entryPath = basePath ?? (card?.cardId ? "/t/" + card.cardId : undefined);
  const pointLabel = card?.pointType === "online" ? "" : card?.pointLabel ?? "";
  const itemIds = new Set(items.map(item => item.id));
  const visiblePhotos = isPublic ? shop.photos.filter(photo => photo.visible) : [];
  const storePhotos = visiblePhotos.filter(photo => photo.itemId === null);
  const itemPhotos = visiblePhotos.filter(photo => photo.itemId !== null && itemIds.has(photo.itemId));
  const { businessHours, address, description, mapPin } = merchant;
  const longName = merchant.name.length > 22;
  const longPoint = pointLabel.length > 16;
  const longHours = businessHours.trim().length > 26 || businessHours.includes("\n");
  const longAddress = address.trim().length > 30 || address.includes("\n");
  const hasDetails = Boolean(description.trim() || longName || longPoint || longHours || longAddress);
  const prefix = preview ? "preview-store" : "store";
  const catalogId = prefix + "-catalog";
  const detailsId = prefix + "-details";
  const sections = [
    ...(items.length ? [{ id: catalogId, label: "本店项目" }] : []),
    ...(hasDetails ? [{ id: detailsId, label: "门店信息" }] : []),
  ];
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
              {actions.map(({ app, label, Icon }) => {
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
        {sections.length > 1 && <StorefrontNav sections={sections} />}
        {items.length > 0 && <StorefrontCatalog id={catalogId} shopId={merchant.id} category={merchant.category} items={items} photos={itemPhotos} preview={preview} />}
        {hasDetails && <section className={styles.details} id={detailsId} aria-labelledby={detailsId + "-title"}>
          <h2 id={detailsId + "-title"}>门店信息</h2>
          {description.trim() && <p>{description}</p>}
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
