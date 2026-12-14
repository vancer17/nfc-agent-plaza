/** 门店卡片内的实景和只读位置视图，商家草稿与顾客入口共用同一套交互。 */
"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronRight, MapPin, Maximize2, X } from "lucide-react";
import type { ShopMapPin } from "@/domain/shop-map";
import type { ShopPhoto } from "@/domain/shops";
import { selectShopCover, ShopCover, ShopPhotoViewer, StorefrontAlbum } from "./store-gallery";
import { useStorefrontDialog } from "./storefront-dialog";
import { StorefrontMap } from "./storefront-map";
import styles from "./storefront.module.css";

interface StorefrontHeroProps {
  name: string;
  shopId: string;
  cardId?: string;
  preview: boolean;
  hasPin: boolean;
  draftPin?: Pick<ShopMapPin, "lat" | "lng" | "crs" | "source">;
  address: string;
  longAddress: boolean;
  detailsId: string;
  photos: ShopPhoto[];
  identity: ReactNode;
  hours: ReactNode;
  actions: ReactNode;
}

export function StorefrontHero({
  name, shopId, cardId, preview, hasPin, draftPin, address, longAddress, detailsId, photos, identity, hours, actions,
}: StorefrontHeroProps) {
  const cover = selectShopCover(photos);
  const [showMap, setShowMap] = useState(false);
  const [overlay, setOverlay] = useState<"cover" | "album" | "map" | null>(null);
  const [largeMap, setLargeMap] = useState<HTMLDivElement | null>(null);
  const mediaId = useId();
  const compact = hasPin && (!cover || showMap);
  const expanded = hasPin && overlay === "map";
  const hasAddress = Boolean(address.trim());
  const dismiss = () => setOverlay(null);

  return <header className={styles.hero} data-media-mode={expanded ? "expanded" : compact ? "compact" : "album"}
    data-has-media={Boolean(cover || hasPin)}>
    {(cover || hasPin) && <div data-store-media="" className={styles.cover}>
      <div id={mediaId} className={styles.mediaContent}>
        {!compact && cover && <button type="button" className={styles.coverButton} aria-label="查看完整封面"
          aria-haspopup="dialog" onClick={() => setOverlay("cover")}>
          <ShopCover shopId={shopId} photos={photos} alt={name + "门店封面"} preview={preview} hero />
        </button>}
        {(compact || (expanded && largeMap)) && <StorefrontMap name={name} shopId={shopId} cardId={cardId}
          preview={preview} pin={draftPin} mode={expanded ? "expanded" : "compact"} expandedHost={largeMap} />}
        {compact && <button type="button" className={styles.mapToggle} aria-haspopup="dialog" onClick={() => setOverlay("map")}>
          <span><Maximize2 size={15} aria-hidden="true" />展开地图</span>
        </button>}
      </div>
      {cover && <div className={styles.mediaTabs} role="group" aria-label="门店图片与位置">
        <button type="button" aria-pressed={!compact} aria-controls={mediaId} onClick={() => setShowMap(false)}>封面</button>
        {hasPin && <button type="button" aria-pressed={compact} aria-controls={mediaId} onClick={() => setShowMap(true)}>地图</button>}
        <button type="button" aria-haspopup="dialog" onClick={() => setOverlay("album")}>
          相册 {photos.length}<ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>}
    </div>}
    <div className={styles.summary}>
      {identity}
      {(hours || hasAddress || hasPin) && <dl className={styles.facts}>
        {hours}
        {(hasAddress || hasPin) && <div className={styles.addressRow}>
          <dt><MapPin size={17} aria-hidden="true" /><span className="sr-only">门店地址</span></dt>
          <dd>
            {hasPin ? <button type="button" className={styles.addressLink} aria-haspopup="dialog" onClick={() => setOverlay("map")}>
              <span>{address.trim() || "查看门店位置"}</span><ChevronRight size={15} aria-hidden="true" />
            </button> : longAddress ? <a href={"#" + detailsId}>
              <span>{address}</span><ChevronRight size={14} aria-hidden="true" />
            </a> : address}
          </dd>
        </div>}
      </dl>}
      {actions}
    </div>
    {expanded && <MapDialog name={name} address={address} onDismiss={dismiss} setHost={setLargeMap} />}
    {overlay === "cover" && cover && <ShopPhotoViewer shopId={shopId} photos={[cover]} preview={preview}
      title="完整封面" onDismiss={dismiss} />}
    {overlay === "album" && <StorefrontAlbum shopId={shopId} photos={photos} preview={preview} onDismiss={dismiss} />}
  </header>;
}

function MapDialog({ name, address, onDismiss, setHost }: {
  name: string; address: string; onDismiss(): void; setHost(host: HTMLDivElement | null): void;
}) {
  const { dialogProps, dismiss } = useStorefrontDialog(onDismiss);
  return <dialog {...dialogProps} className={styles.mapDialog} aria-label="门店位置">
    <div className={styles.mapHeading}>
      <strong>门店位置</strong>
      <button type="button" onClick={dismiss}><X size={17} aria-hidden="true" />关闭地图</button>
    </div>
    <div ref={setHost} className={styles.largeMap} />
    <footer className={styles.mapAddress}>
      <strong>{name}</strong>
      {address.trim() && <p><MapPin size={17} aria-hidden="true" />{address}</p>}
    </footer>
  </dialog>;
}
