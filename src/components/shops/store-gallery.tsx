/** 目录封面、公开相册和项目图片使用同一套浏览交互。 */
"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { ShopPhoto } from "@/domain/shops";
import { Images, X, ZoomIn, ZoomOut } from "lucide-react";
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

export function selectShopCover(photos: ShopPhoto[]): ShopPhoto | undefined {
  const gallery = photos.filter((photo) => photo.visible && photo.itemId === null);
  return gallery.find((photo) => photo.cover) ?? gallery.find((photo) => photo.category === "exterior") ?? gallery[0];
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
      <div className={styles.categories} role="group" aria-label="照片分类">
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
        {categories.map(category => <button type="button" key={category} aria-pressed={filter !== "all" && normalizedPhotoCategory(filter) === category}
          onClick={() => setFilter(category)}>{photoCategoryLabels[category]}</button>)}
      </div>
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

interface ViewerProps extends AlbumProps {
  initialId?: string;
  title?: string;
  item?: { name: string; type: string };
  trackBack?: boolean;
}

function ZoomablePhoto({ src, alt }: { src: string; alt: string }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(100);
  useLayoutEffect(() => {
    const box = viewport.current;
    if (!box) return;
    box.scrollLeft = (box.scrollWidth - box.clientWidth) / 2;
    box.scrollTop = (box.scrollHeight - box.clientHeight) / 2;
  }, [zoom]);

  return <>
    <div ref={viewport} className={styles.photoViewport} data-zoom={zoom}>
      {/* eslint-disable-next-line @next/next/no-img-element -- 大图始终使用未裁剪的详情图。 */}
      <img src={src} alt={alt} style={{ width: zoom + "%", height: zoom + "%" }} draggable={false} />
    </div>
    <div className={styles.zoom} role="group" aria-label="图片缩放">
      <button type="button" aria-label="缩小图片" disabled={zoom === 100} onClick={() => setZoom(zoom - 50)}><ZoomOut size={18} /></button>
      <button type="button" aria-label="还原图片" title="还原图片" disabled={zoom === 100} onClick={() => setZoom(100)}>{zoom}%</button>
      <button type="button" aria-label="放大图片" disabled={zoom === 300} onClick={() => setZoom(zoom + 50)}><ZoomIn size={18} /></button>
    </div>
  </>;
}

/** 所有公开入口共用的原生对话框。仅在打开时加载当前大图。 */
export function ShopPhotoViewer({ shopId, photos, initialId, preview = false, title, item, trackBack, onDismiss }: ViewerProps) {
  const { dialogProps, dismiss } = useStorefrontDialog(onDismiss, trackBack);
  const [selectedId, setSelectedId] = useState(initialId);
  const list = photos.filter((photo) => photo.visible);
  const index = Math.max(0, list.findIndex((photo) => photo.id === selectedId));
  const current = list[index];
  const meta = current?.takenOn ? `拍摄于 ${current.takenOn}` : current ? `更新于 ${new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai" }).format(new Date(current.uploadedAt))}` : "";

  function move(offset: number) {
    const next = list[(index + offset + list.length) % list.length];
    if (next) setSelectedId(next.id);
  }

  return <dialog {...dialogProps} aria-label={item?.name ?? title ?? "商家照片"} className={styles.lightbox}
    onKeyDown={(e) => {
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
      <ZoomablePhoto key={current.id} src={shopPhotoUrl(shopId, current.id, false, preview)}
        alt={current.caption || photoCategoryLabels[current.category]} />
      {list.length > 1 && <div className={styles.pager}>
        <button type="button" onClick={() => move(-1)}>上一张</button>
        <span aria-live="polite">{index + 1} / {list.length}</span>
        <button type="button" onClick={() => move(1)}>下一张</button>
      </div>}
      <p>{current.caption || photoCategoryLabels[current.category]}</p>
      <small>商家提供 · {meta}</small>
    </div>}
  </dialog>;
}

interface GalleryProps { shopId: string; itemId: string | null; photos: ShopPhoto[]; }

export function ShopPhotoGallery({ shopId, itemId, photos }: GalleryProps) {
  const [opened, setOpened] = useState<string | null>(null);
  const list = photos.filter((photo) => photo.visible && photo.itemId === itemId);
  if (!list.length) return null;
  function tile(photo: ShopPhoto, index: number) {
    return <button type="button" key={photo.id} className={styles.tile}
      aria-label={`查看${photo.caption || photoCategoryLabels[photo.category]}大图`} onClick={() => setOpened(photo.id)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- 相册使用预生成的轻量缩略图。 */}
      <img src={shopPhotoUrl(shopId, photo.id, true)} alt={photo.caption || photoCategoryLabels[photo.category]} loading="lazy"/>
      {itemId && index === 0 && list.length > 1 && <span>{list.length} 张</span>}
    </button>;
  }
  return <div className={styles.gallery}>
    {itemId === null ? <details className={styles.album}>
      <summary><Images size={17} aria-hidden="true"/>门店实景 <small>{list.length} 张</small></summary>
      {(["exterior", "interior", "facility", "other"] as const).map((cat) => {
        const part = list.filter((photo) => normalizedPhotoCategory(photo.category) === cat);
        return part.length ? <section key={cat}><h3>{photoCategoryLabels[cat]}</h3><div className={styles.tiles}>{part.map(tile)}</div></section> : null;
      })}
    </details> : tile(list[0], 0)}
    {opened && list.some(photo => photo.id === opened) && <ShopPhotoViewer trackBack={false} shopId={shopId} photos={list} initialId={opened} onDismiss={() => setOpened(null)}/>}
  </div>;
}
