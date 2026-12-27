/** 门店主页的公开项目和相册摘要。浏览操作独立于评价与出片素材选择。 */
"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { CatalogItem } from "@/domain/a1/schema";
import {
  CATALOG_ITEM_TYPE_OPTIONS, catalogItemTypeLabel, normalizedCatalogItemType,
} from "@/domain/catalog-items";
import { selectItemCover, selectShopCover, type ShopPhoto } from "@/domain/shops";
import { CoverFrame } from "./cover-frame";
import { photoCategoryLabels, shopPhotoUrl, ShopPhotoViewer, StorefrontAlbum } from "./store-gallery";
import styles from "./storefront-sections.module.css";

/** 项目展示字段，排除内部说明与生成素材。 */
type StoreItem = Pick<CatalogItem, "id" | "name" | "type" | "typeLabel" | "mainPhotoId">;
/** 由主页按可见性和用途分组的栏目照片。 */
interface MediaProps { id: string; shopId: string; photos: ShopPhoto[]; preview?: boolean }

/** 依据当前类型筛选项目，使用商家指定的可见主图，缺图时保留名称和类型。 */
export function StorefrontCatalog({ id, shopId, items, photos, preview, limit }:
  MediaProps & { items: StoreItem[]; limit: number }): ReactElement | null {
  const [filter, setFilter] = useState<ReturnType<typeof normalizedCatalogItemType> | "all">("all");
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  if (!items.length) return null;

  const types = [...new Set(items.map(/** 兼容历史项目类型。 */ item => normalizedCatalogItemType(item.type)))];
  const showFilters = items.length > limit && types.length > 1;
  const activeFilter = showFilters && filter !== "all" && types.includes(filter) ? filter : "all";
  const filtered = activeFilter === "all" ? items : items.filter(/** 按归一后的类型匹配。 */ item =>
    normalizedCatalogItemType(item.type) === activeFilter);
  const grouped = new Map<string, ShopPhoto[]>();
  for (const photo of photos) {
    if (!photo.visible || photo.itemId === null) continue;
    const group = grouped.get(photo.itemId);
    if (group) group.push(photo);
    else grouped.set(photo.itemId, [photo]);
  }
  const current = items.find(/** 匹配当前大图所属项目。 */ item => item.id === selected);
  const currentPhotos = current ? grouped.get(current.id) ?? [] : [];

  /** 切换类型时收起之前的展开列表。 */
  function selectType(type: typeof filter): void {
    setFilter(type);
    setExpanded(false);
  }

  return <section id={id} aria-labelledby={`${id}-heading`} className={styles.section}>
    <div className={styles.head}>
      <h2 id={`${id}-heading`}>本店项目</h2>
      {filtered.length > limit && <button type="button" className={styles.more} aria-expanded={expanded}
        aria-controls={`${id}-items`} onClick={/** 切换当前分类的展开状态。 */ () => setExpanded(!expanded)}>
        {expanded ? "收起项目" : `查看全部 ${filtered.length} 项`}<ChevronRight size={14} aria-hidden="true"/>
      </button>}
    </div>
    {showFilters && <div role="group" aria-label="项目类型" className={styles.filters}>
      <button type="button" aria-pressed={activeFilter === "all"}
        onClick={/** 取消类型筛选。 */ () => selectType("all")}>全部</button>
      {types.map(/** 仅呈现当前门店使用的类型。 */ type =>
        <button type="button" key={type} aria-pressed={activeFilter === type} onClick={/** 按类型筛选。 */ () => selectType(type)}>
          {CATALOG_ITEM_TYPE_OPTIONS.find(/** 取得通用类型名。 */ option => option.value === type)?.label ?? "其他"}
        </button>)}
    </div>}
    <div id={`${id}-items`} className={styles.tiles}>
      {(expanded ? filtered : filtered.slice(0, limit)).map(/** 主图只影响展示，不改变相册顺序。 */ item => {
        const image = selectItemCover(grouped.get(item.id) ?? [], item);
        const info = <><strong>{item.name}</strong><small>{catalogItemTypeLabel(item)}</small></>;
        if (!image) return <div className={styles.textItem} key={item.id}>{info}</div>;
        return <button key={item.id} type="button" aria-haspopup="dialog" className={styles.item}
          onClick={/** 查看该项目资料与照片。 */ () => setSelected(item.id)}>
          <span className={styles.itemPhoto}>
            <CoverFrame src={shopPhotoUrl(shopId, image.id, true, preview)} view={image.coverView} loading="lazy" alt="" />
          </span>
          {info}
        </button>;
      })}
    </div>
    {current && currentPhotos.length > 0 && <ShopPhotoViewer shopId={shopId} photos={currentPhotos} initialId={selectItemCover(currentPhotos, current)?.id}
      item={{ name: current.name, type: catalogItemTypeLabel(current) }} preview={preview}
      onDismiss={/** 关闭详情并保留筛选。 */ () => setSelected(null)}/>}
  </section>;
}

/** 相册摘要直接打开指定照片，完整入口保留原相册的分类和返回层级。 */
export function StorefrontAlbumSection({ id, shopId, photos, preview }: MediaProps): ReactElement {
  const [viewer, setViewer] = useState<{ photoId: string } | "album" | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [canBack, setCanBack] = useState(false);
  const [canNext, setCanNext] = useState(false);
  const cover = selectShopCover(photos);
  // 摘要优先展示封面之外的照片，读屏序号与原图浏览器一致，完整相册始终使用原数组。
  const summary = Array.from(photos.entries());
  const coverIndex = cover ? photos.indexOf(cover) : -1;
  if (coverIndex >= 0) summary.push(...summary.splice(coverIndex, 1));

  useEffect(/** 随实际容器和滚动位置控制翻页按钮，覆盖预览宽度切换。 */ () => {
    const row = strip.current;
    if (!row) return;
    /** 边界保留一个像素的亚像素取整余量。 */
    function update(): void {
      if (!row) return;
      setCanBack(row.scrollLeft > 1);
      setCanNext(row.scrollWidth - row.clientWidth - row.scrollLeft > 1);
    }
    const resize = new ResizeObserver(update);
    resize.observe(row);
    row.addEventListener("scroll", update, { passive: true });
    update();
    return /** 移除已卸载相册的观测和滚动监听。 */ () => {
      resize.disconnect();
      row.removeEventListener("scroll", update);
    };
  }, [photos.length]);

  /** 一次滚动一屏，最终位置交给缩略图吸附点。 */
  function page(direction: -1 | 1): void {
    const row = strip.current;
    if (row) row.scrollBy({ left: row.clientWidth * direction });
  }

  /** 键盘移动只定位缩略图，打开大图仍由按钮原生按键处理。 */
  function seek(event: KeyboardEvent<HTMLDivElement>): void {
    if (!(event.target instanceof HTMLButtonElement) || event.altKey || event.ctrlKey || event.metaKey) return;
    let target: Element | null;
    switch (event.key) {
      case "ArrowLeft": target = event.target.previousElementSibling; break;
      case "ArrowRight": target = event.target.nextElementSibling; break;
      case "Home": target = event.currentTarget.firstElementChild; break;
      case "End": target = event.currentTarget.lastElementChild; break;
      default: return;
    }
    event.preventDefault();
    if (target instanceof HTMLButtonElement) target.focus();
  }

  /** 关闭弹层并将焦点交还原入口。 */
  const dismiss = (): void => setViewer(null);
  return <section id={id} aria-labelledby={`${id}-heading`} className={`${styles.section} ${styles.albumSection}`}>
    <div className={styles.head}>
      <h2 id={`${id}-heading`}>门店相册</h2>
      <div className={styles.albumActions}>
        {(canBack || canNext) && <div className={styles.pages}>
          <button type="button" aria-label="上一组照片" aria-controls={`${id}-strip`} disabled={!canBack}
            onClick={/** 翻至前一屏。 */ () => page(-1)}><ChevronLeft size={17} aria-hidden="true" /></button>
          <button type="button" aria-label="下一组照片" aria-controls={`${id}-strip`} disabled={!canNext}
            onClick={/** 翻至后一屏。 */ () => page(1)}><ChevronRight size={17} aria-hidden="true" /></button>
        </div>}
        <button type="button" className={styles.more} aria-haspopup="dialog" aria-label="查看完整相册"
          onClick={/** 打开完整分类相册。 */ () => setViewer("album")}>
          全部 {photos.length} 张<ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
    <div id={`${id}-strip`} ref={strip} className={styles.albumStrip} onKeyDown={seek}>
      {summary.map(/** 缩略图只请求公开门店照片，草稿使用商家地址。 */ ([index, photo]) =>
        <button type="button" key={photo.id} aria-haspopup="dialog"
          aria-label={`浏览第 ${index + 1} 张门店照片，${photo.caption || photoCategoryLabels[photo.category]}`}
          onClick={/** 从点选照片开始浏览全部门店原图。 */ () => setViewer({ photoId: photo.id })}>
          {/* eslint-disable-next-line @next/next/no-img-element -- 相册摘要直接使用已生成的缩略图。 */}
          <img src={shopPhotoUrl(shopId, photo.id, true, preview)} alt="" loading="lazy" decoding="async" />
        </button>)}
    </div>
    {viewer === "album" ? <StorefrontAlbum shopId={shopId} photos={photos} preview={preview} onDismiss={dismiss} />
      : viewer && <ShopPhotoViewer shopId={shopId} photos={photos} initialId={viewer.photoId} preview={preview} onDismiss={dismiss} />}
  </section>;
}
