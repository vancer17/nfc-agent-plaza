/** 门店卡片内的实景和只读位置视图，商家草稿与顾客入口共用同一套交互。 */
"use client";

import { useId, useState, type ReactElement, type ReactNode } from "react";
import { ChevronRight, Images, MapPin, Maximize2, X } from "lucide-react";
import type { ShopMapPin } from "@/domain/shop-map";
import { selectShopCover, type ShopPhoto } from "@/domain/shops";
import { ShopCover, ShopPhotoViewer, StorefrontAlbum } from "./store-gallery";
import { useStorefrontDialog } from "./storefront-dialog";
import { StorefrontMap } from "./storefront-map";
import styles from "./storefront.module.css";

/** 实景封面上的控件状态。取景编辑器省略交互，保留真实遮挡范围。 */
interface MediaToolsProps {
  hasPin: boolean;
  photoCount: number;
  controls?: {
    mediaId: string;
    compact: boolean;
    /** 切换原位地图与封面。 */
    selectMap(show: boolean): void;
    /** 打开完整的分类相册。 */
    openAlbum(): void;
  };
}

/** 主页与取景器共用的封面工具，单图没有相册入口，缺少标注则省略切换。 */
export function StorefrontMediaTools({ hasPin, photoCount, controls }: MediaToolsProps): ReactElement | null {
  if (!photoCount || (!hasPin && photoCount === 1)) return null;
  return <div className={styles.mediaTools} data-map={controls?.compact} inert={!controls}
    role="group" aria-label="门店图片与位置">
    {hasPin && <div className={styles.mediaTabs}>
      <button type="button" aria-pressed={!controls?.compact} aria-controls={controls?.mediaId}
        onClick={/** 收起原位地图。 */ () => controls?.selectMap(false)}>封面</button>
      <button type="button" aria-pressed={Boolean(controls?.compact)} aria-controls={controls?.mediaId}
        onClick={/** 首次切换时按需加载地图。 */ () => controls?.selectMap(true)}>地图</button>
    </div>}
    {photoCount > 1 && <button type="button" className={styles.albumButton} aria-haspopup="dialog" onClick={controls?.openAlbum}>
      <Images size={15} aria-hidden="true" />相册 {photoCount}
    </button>}
  </div>;
}

/** 顾客端与商家预览共用的门店资料、公开照片及可选位置。 */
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

/** 弹层状态与封面切换分开，关闭大图和地图后回到原视图。 */
export function StorefrontHero({
  name, shopId, cardId, preview, hasPin, draftPin, address, longAddress, detailsId, photos, identity, hours, actions,
}: StorefrontHeroProps): ReactElement {
  const cover = selectShopCover(photos);
  const [showMap, setShowMap] = useState(false);
  const [overlay, setOverlay] = useState<"cover" | "album" | "map" | null>(null);
  const [largeMap, setLargeMap] = useState<HTMLDivElement | null>(null);
  const mediaId = useId();
  const compact = hasPin && (!cover || showMap);
  const expanded = hasPin && overlay === "map";
  const hasAddress = Boolean(address.trim());
  /** 关闭当前浮层，保留底层内容。 */
  const dismiss = (): void => setOverlay(null);
  /** 从封面或地址展开大地图。 */
  const expandMap = (): void => setOverlay("map");
  /** 保持底图，叠加分类相册。 */
  const openAlbum = (): void => setOverlay("album");

  return <header className={styles.hero} data-media-mode={expanded ? "expanded" : compact ? "compact" : "album"}
    data-has-media={Boolean(cover || hasPin)}>
    {(cover || hasPin) && <div data-store-media="" className={styles.cover}>
      <div id={mediaId} className={styles.mediaContent}>
        {!compact && cover && <button type="button" className={styles.coverButton} aria-label="查看完整封面"
          aria-haspopup="dialog" onClick={/** 查看未裁剪的封面。 */ () => setOverlay("cover")}>
          <ShopCover shopId={shopId} photos={photos} alt={name + "门店封面"} preview={preview} hero />
        </button>}
        {(compact || (expanded && largeMap)) && <StorefrontMap name={name} shopId={shopId} cardId={cardId}
          preview={preview} pin={draftPin} mode={expanded ? "expanded" : "compact"} expandedHost={largeMap} />}
        {compact && <button type="button" className={styles.mapToggle} aria-haspopup="dialog" onClick={expandMap}>
          <span><Maximize2 size={15} aria-hidden="true" />展开地图</span>
        </button>}
      </div>
      {cover && <StorefrontMediaTools hasPin={hasPin} photoCount={photos.length}
        controls={{ mediaId, compact, selectMap: setShowMap, openAlbum }} />}
    </div>}
    <div className={styles.summary}>
      {identity}
      {(hours || hasAddress || hasPin) && <dl className={styles.facts}>
        {hours}
        {(hasAddress || hasPin) && <div className={styles.addressRow}>
          <dt><MapPin size={17} aria-hidden="true" /><span className="sr-only">门店地址</span></dt>
          <dd>
            {hasPin ? <button type="button" className={styles.addressLink} aria-haspopup="dialog" onClick={expandMap}>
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

/** 大地图沿用原位地图实例，退出后由通用弹窗钩子恢复焦点。 */
function MapDialog({ name, address, onDismiss, setHost }: {
  name: string;
  address: string;
  /** 关闭地图浮层。 */
  onDismiss(): void;
  /** 注册大地图挂载位置。 */
  setHost(host: HTMLDivElement | null): void;
}): ReactElement {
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
