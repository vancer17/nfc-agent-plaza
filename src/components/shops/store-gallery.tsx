/** 目录封面、公开相册和项目图片使用同一套浏览交互。 */
"use client";

import { useState, type ReactElement } from "react";
import { selectItemCover, selectShopCover, type ShopPhoto } from "@/domain/shops";
import { Images, X } from "lucide-react";
import { PhotoViewport } from "./photo-viewport";
import { CoverFrame } from "./cover-frame";
import { useStorefrontDialog } from "./storefront-dialog";
import styles from "./photos.module.css";

export const photoCategoryLabels: Record<ShopPhoto["category"], string> = {
  exterior: "门店外观", interior: "店内环境", facility: "工作区/设施", kitchen: "工作区/设施", other: "其他", item: "项目照片",
};

/** 旧版后厨照片按中性工作区展示，不改写未编辑的持久化分类。 */
export function normalizedPhotoCategory(category: ShopPhoto["category"]): Exclude<ShopPhoto["category"], "kitchen"> {
  return category === "kitchen" ? "facility" : category;
}

export function shopPhotoUrl(shopId: string, photoId: string, thumb = false, preview = false): string {
  const shop = encodeURIComponent(shopId);
  const base = preview ? `/api/merchant/shops/${shop}/photos` : `/api/shop-photos/${shop}`;
  return `${base}/${encodeURIComponent(photoId)}${thumb ? "?size=thumb" : ""}`;
}

interface CoverProps {
  shopId: string;
  photos: ShopPhoto[];
  alt: string;
  className?: string;
  hero?: boolean;
  preview?: boolean;
}

export function ShopCover({ shopId, photos, alt, className, hero = false, preview = false }: CoverProps) {
  const cover = selectShopCover(photos);
  if (!cover) return null;
  const src = shopPhotoUrl(shopId, cover.id, !hero, preview);
  return <CoverFrame src={src} alt={alt} view={cover.coverView} loading={hero ? "eager" : "lazy"}
    className={className ? className + " " + styles.thumbnail : undefined} />;
}

interface AlbumProps {
  shopId: string;
  photos: ShopPhoto[];
  preview?: boolean;
  onDismiss(): void;
}

/** 大图叠在图库上，关闭后保留分类、滚动位置和原缩略图焦点。 */
export function StorefrontAlbum({ shopId, photos, preview, onDismiss }: AlbumProps) {
  const { dialogProps, dismiss } = useStorefrontDialog(onDismiss);
  const [filter, setFilter] = useState<ShopPhoto["category"] | "all">("all");
  const [selected, setSelected] = useState<string | null>(null);
  const album = photos.filter(photo => photo.visible && photo.itemId === null);
  const categories = [...new Set(album.map(photo => normalizedPhotoCategory(photo.category)))];
  const filtered = filter === "all" ? album : album.filter(photo => normalizedPhotoCategory(photo.category) === normalizedPhotoCategory(filter));

  return <dialog {...dialogProps} className={styles.albumDialog} aria-label="门店相册">
    <div className={styles.albumHead}>
      <h2>门店相册</h2>
      <button type="button" aria-label="关闭相册" onClick={dismiss}><X size={20} /></button>
    </div>
    <div className={styles.albumBody}>
      {categories.length > 1 && <div className={styles.categories} role="group" aria-label="照片分类">
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
        {categories.map(category => <button type="button" key={category} aria-pressed={filter !== "all" && normalizedPhotoCategory(filter) === category}
          onClick={() => setFilter(category)}>{photoCategoryLabels[category]}</button>)}
      </div>}
      <div className={styles.albumGrid}>
        {filtered.map((photo, index) => <button type="button" key={photo.id} aria-haspopup="dialog"
          aria-label={`查看${photo.caption || photoCategoryLabels[photo.category]}大图，第 ${index + 1} 张，共 ${filtered.length} 张`}
          onClick={() => setSelected(photo.id)}>
          {/* eslint-disable-next-line @next/next/no-img-element -- 相册仅请求已生成的缩略图。 */}
          <img src={shopPhotoUrl(shopId, photo.id, true, preview)} alt="" loading="lazy" decoding="async" />
        </button>)}
      </div>
    </div>
    {selected && <ShopPhotoViewer shopId={shopId} photos={filtered} initialId={selected}
      preview={preview} onDismiss={() => setSelected(null)} />}
  </dialog>;
}

/** 商户相册可查看自己尚未公开的照片，顾客主页与草稿预览仍只展示公开图。 */
interface ViewerProps extends AlbumProps {
  includeHidden?: boolean;
  initialId?: string;
  title?: string;
  item?: { name: string; type: string };
  trackBack?: boolean;
}

/** 所有公开入口共用的原生对话框。仅在打开时加载当前大图。 */
export function ShopPhotoViewer({
  shopId, photos, initialId, preview = false, includeHidden, title, item, trackBack, onDismiss,
}: ViewerProps): ReactElement {
  const { dialogProps, dismiss } = useStorefrontDialog(onDismiss, trackBack);
  const [selectedId, setSelectedId] = useState(initialId);
  const list = preview && includeHidden ? photos : photos.filter(/** 顾客和顾客预览都过滤隐藏照片。 */ (photo): boolean => photo.visible);
  const index = Math.max(0, list.findIndex(/** 选图失效时退回第一张可读照片。 */ (photo): boolean => photo.id === selectedId));
  const current = list[index];

  /** 手势和辅助按钮共用当前列表的环形浏览顺序。 */
  function move(offset: number): void {
    const next = list[(index + offset + list.length) % list.length];
    if (next) setSelectedId(next.id);
  }

  return <dialog {...dialogProps} aria-label={item?.name ?? title ?? "商家照片"} className={styles.lightbox}
    onKeyDown={/** 使用方向键浏览同组照片。 */ (e): void => {
      if (list.length > 1 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        move(e.key === "ArrowLeft" ? -1 : 1);
      }
    }}>
    <div className={styles.albumHead}>
      <h2>{item ? <><small>{item.type}</small>{item.name}</> : title ?? "门店照片"}</h2>
      <button type="button" aria-label={item ? "关闭项目详情" : "关闭大图"} onClick={dismiss}><X size={20} /></button>
    </div>
    {current && <div className={styles.viewer}>
      <PhotoViewport src={shopPhotoUrl(shopId, current.id, false, preview)}
        index={index} count={list.length} onMove={move} alt={current.caption || photoCategoryLabels[current.category]} />
      {!current.visible && <small>已隐藏</small>}
      {current.caption && <p>{current.caption}</p>}
    </div>}
  </dialog>;
}

/** 到店评价的门店实景与项目照片按归属隔离。 */
interface GalleryProps {
  shopId: string;
  itemId: string | null;
  mainPhotoId?: string | null;
  photos: ShopPhoto[];
}

/** 项目入口使用主图取景，打开后从对应的完整照片开始按原顺序浏览。 */
export function ShopPhotoGallery({ shopId, itemId, mainPhotoId, photos }: GalleryProps): ReactElement | null {
  const [opened, setOpened] = useState<string | null>(null);
  const list = photos.filter(/** 仅展示当前归属的公开照片。 */ (photo): boolean => photo.visible && photo.itemId === itemId);
  if (!list.length) return null;
  const main = itemId === null ? undefined : selectItemCover(list, { id: itemId, mainPhotoId });

  /** 门店实景展示相册缩略图，项目卡片复用顾客主页的主图画框。 */
  function tile(photo: ShopPhoto): ReactElement {
    const alt = photo.caption || photoCategoryLabels[photo.category];
    const src = shopPhotoUrl(shopId, photo.id, true);
    return <button type="button" key={photo.id} className={styles.tile} aria-label={`查看${alt}大图`}
      onClick={/** 当前缩略图决定大图起点。 */ (): void => setOpened(photo.id)}>
      {itemId === null
        ? /* eslint-disable-next-line @next/next/no-img-element -- 相册使用预生成的轻量缩略图。 */
          <img src={src} alt={alt} loading="lazy" />
        : <CoverFrame src={src} alt={alt} loading="lazy" view={photo.coverView} />}
      {itemId !== null && list.length > 1 && <span className={styles.count}>{list.length} 张</span>}
    </button>;
  }

  return <div className={styles.gallery}>
    {itemId === null ? <details className={styles.album}>
      <summary><Images size={17} aria-hidden="true"/>门店实景 <small>{list.length} 张</small></summary>
      {(["exterior", "interior", "facility", "other"] as const).map((cat) => {
        const part = list.filter((photo) => normalizedPhotoCategory(photo.category) === cat);
        return part.length ? <section key={cat}><h3>{photoCategoryLabels[cat]}</h3><div className={styles.tiles}>{part.map(tile)}</div></section> : null;
      })}
    </details> : main && tile(main)}
    {opened && list.some(photo => photo.id === opened) && <ShopPhotoViewer trackBack={false} shopId={shopId} photos={list} initialId={opened} onDismiss={() => setOpened(null)}/>}
  </div>;
}
