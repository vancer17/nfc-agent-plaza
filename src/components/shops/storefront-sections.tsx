/** 门店首页公开项目。查看项目不会替顾客选中任何评价事实。 */
"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { CatalogItem } from "@/domain/a1/schema";
import {
  CATALOG_ITEM_TYPE_OPTIONS, catalogItemTypeLabel, normalizedCatalogItemType,
} from "@/domain/catalog-items";
import type { ShopPhoto } from "@/domain/shops";
import { shopPhotoUrl, ShopPhotoViewer } from "./store-gallery";
import styles from "./storefront-sections.module.css";

type StoreItem = Pick<CatalogItem, "id" | "name" | "type" | "typeLabel">;
interface MediaProps { shopId: string; photos: ShopPhoto[]; preview?: boolean }
const visibleTiles = 6;

export function StorefrontCatalog({ id, shopId, items, photos, preview }:
  MediaProps & { id: string; items: StoreItem[] }) {
  const [filter, setFilter] = useState<ReturnType<typeof normalizedCatalogItemType> | "all">("all");
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  if (!items.length) return null;

  const types = [...new Set(items.map(item => normalizedCatalogItemType(item.type)))];
  const activeFilter = filter !== "all" && types.includes(filter) ? filter : "all";
  const filtered = activeFilter === "all" ? items : items.filter(item => normalizedCatalogItemType(item.type) === activeFilter);
  const grouped = new Map<string, ShopPhoto[]>();
  for (const photo of photos) {
    if (!photo.visible || photo.itemId === null) continue;
    const group = grouped.get(photo.itemId);
    if (group) group.push(photo);
    else grouped.set(photo.itemId, [photo]);
  }
  const pictured = filtered.some(item => grouped.has(item.id));
  const current = items.find(item => item.id === selected);

  function selectType(type: typeof filter) {
    setFilter(type);
    setExpanded(false);
  }

  return <section id={id} aria-labelledby={`${id}-heading`} className={styles.section}>
    <div className={styles.head}>
      <h2 id={`${id}-heading`}>本店项目</h2>
      {filtered.length > visibleTiles && <button type="button" className={styles.more} aria-expanded={expanded}
        aria-controls={`${id}-items`} onClick={() => setExpanded(!expanded)}>{expanded ? "收起项目" : `查看全部 ${filtered.length} 项`}<ChevronRight size={14} aria-hidden="true"/></button>}
    </div>
    {types.length > 1 && <div role="group" aria-label="项目类型" className={styles.filters}>
      <button type="button" aria-pressed={activeFilter === "all"} onClick={() => selectType("all")}>全部</button>
      {types.map(type => <button type="button" key={type} aria-pressed={activeFilter === type} onClick={() => selectType(type)}>
        {CATALOG_ITEM_TYPE_OPTIONS.find(option => option.value === type)?.label ?? "其他"}</button>)}
    </div>}
    <div id={`${id}-items`} className={pictured ? `${styles.tiles} ${expanded ? styles.expanded : ""}` : styles.textItems}>
      {(expanded ? filtered : filtered.slice(0, visibleTiles)).map(item => {
        const image = grouped.get(item.id)?.[0];
        return <button key={item.id} type="button" aria-haspopup="dialog" className={`${styles.item} ${image ? "" : styles.textItem}`}
          onClick={() => setSelected(item.id)}>
          {/* eslint-disable-next-line @next/next/no-img-element -- 目录仅加载商家公开的项目缩略图。 */}
          {image && <img src={shopPhotoUrl(shopId, image.id, true, preview)} alt="" loading="lazy" decoding="async"/>}
          <strong>{item.name}</strong><small>{catalogItemTypeLabel(item)}</small>
        </button>;
      })}
    </div>
    {current && <ShopPhotoViewer shopId={shopId} photos={grouped.get(current.id) ?? []}
      item={{ name: current.name, type: catalogItemTypeLabel(current) }} preview={preview} onDismiss={() => setSelected(null)}/>}
  </section>;
}
