/** 门店与项目的照片分类、可见性及移除确认。仅改动选中的照片，出片授权由独立入口管理。 */
"use client";

import { useState, type ChangeEvent, type ReactElement } from "react";
import type { ShopPhoto } from "@/domain/shops";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { normalizedPhotoCategory, photoCategoryLabels } from "./store-gallery";
import styles from "./stores.module.css";

/** 门店可编辑分类。历史后厨图仍按设施展示，仅在明确改分类时写入新值。 */
export const storeCategories = ["exterior", "interior", "facility", "other"] as const satisfies readonly ShopPhoto["category"][];

/** 单张修改分类与批量编辑、移除均按编号作用于同一归属的照片。 */
interface PhotoChangeProps {
  photos: ShopPhoto[];
  selected: Set<string>;
  mainPhotoId?: string | null;
  onChange: (photos: ShopPhoto[]) => void;
  onDismiss: () => void;
}

/** 隐藏时清除显式门店封面，保留取景和出片授权。项目主图编号由相册编辑器统一回退。 */
export function setPhotoVisible(photo: ShopPhoto, visible: boolean): ShopPhoto {
  return visible === photo.visible ? photo : { ...photo, visible, cover: visible && photo.cover };
}

/** 分类和可见范围默认保持不变，避免覆盖多张照片不同的历史配置。 */
export function BatchPhotoDrawer({
  photos, selected, mainPhotoId, onChange, onDismiss, categoryOnly,
}: PhotoChangeProps & { categoryOnly: boolean }): ReactElement {
  const [visibility, setVisibility] = useState("");
  const [category, setCategory] = useState<(typeof storeCategories)[number] | "">("");
  const current = photos.filter(/** 仅检查本次选中的照片。 */ (photo): boolean => selected.has(photo.id));
  const store = current[0]?.itemId === null;
  const original = store && categoryOnly ? normalizedPhotoCategory(current[0].category) : "";
  const clearsMain = mainPhotoId && selected.has(mainPhotoId);
  const clearsCover = current.some(/** 隐藏指定封面将导致回退。 */ (photo): boolean => photo.cover);

  /** 只接收门店适用的分类；空值表示不修改。 */
  function chooseCategory(event: ChangeEvent<HTMLSelectElement>): void {
    const choice = event.target.value;
    setCategory(choice === original ? "" : storeCategories.find(/** 只接收生效的门店分类。 */ (group): boolean => group === choice) ?? "");
  }

  /** 保留未选中图的引用和全部顺序，只有实际发生变化时才写回草稿。 */
  function apply(): void {
    const next = photos.map(/** 单次合并两项独立修改。 */ (photo): ShopPhoto => {
      if (!selected.has(photo.id)) return photo;
      const entry = visibility ? setPhotoVisible(photo, visibility === "public") : photo;
      return store && category && entry.category !== category ? { ...entry, category } : entry;
    });
    if (next.some(/** 通过引用判断是否发生实际修改。 */ (photo, index): boolean => photo !== photos[index])) onChange(next);
    onDismiss();
  }

  return <EditorDrawer title={categoryOnly ? "更改分类" : `批量编辑（${selected.size} 张）`} onApply={apply} onDismiss={onDismiss}
    dirty={Boolean(visibility || category)}>
    {store && <label className={styles.field}>照片分类<select aria-label="照片分类" value={category || original} onChange={chooseCategory}>
      {!categoryOnly && <option value="">保持不变</option>}
      {storeCategories.map(/** 分类名称与相册筛选保持一致。 */ (group): ReactElement =>
        <option key={group} value={group}>{photoCategoryLabels[group]}</option>)}
    </select></label>}
    {!categoryOnly && <label className={styles.field}>可见范围<select aria-label="可见范围" value={visibility}
      onChange={/** 只更改相册公开状态。 */ (event: ChangeEvent<HTMLSelectElement>): void => setVisibility(event.target.value)}>
      <option value="">保持不变</option><option value="public">对顾客展示</option><option value="private">隐藏</option>
    </select></label>}
    {(clearsMain || clearsCover) && visibility === "private" &&
      <p className={styles.hint}>隐藏指定{clearsMain ? "主图" : "封面"}后，将自动从公开照片中选择。</p>}
  </EditorDrawer>;
}

/** 仅在用户确认后从当前草稿移除照片，针对已授权出片的照片说明保存影响。 */
export function RemovePhotosDialog({ photos, selected, mainPhotoId, onChange, onDismiss }: PhotoChangeProps): ReactElement {
  const current = photos.filter(/** 移除影响限于当前选择。 */ (photo): boolean => selected.has(photo.id));
  /** 过滤指定编号，一次更新照片清单。 */
  function remove(): void {
    onChange(photos.filter(/** 保留未选中的照片。 */ (photo: ShopPhoto): boolean => !selected.has(photo.id)));
    onDismiss();
  }
  return <ConfirmDialog title="移除照片" confirmLabel="确认移除" onConfirm={remove} onCancel={onDismiss}>
    确认移除所选的 {selected.size} 张照片？
    {current.some(/** 已授权出片的原图会随移除失效。 */ (photo): boolean => photo.a2Enabled === true) &&
      "保存门店后，已用于碰卡出片的照片也会从出片素材中移除。"}
    {mainPhotoId && selected.has(mainPhotoId) && "项目主图将恢复自动选择。"}
    {current.some(/** 指定封面即将随照片移除。 */ (photo): boolean => photo.cover) && "门店封面将恢复自动选择。"}
  </ConfirmDialog>;
}
