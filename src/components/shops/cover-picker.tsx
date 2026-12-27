/** 门店在相册顶部管理封面，项目只在当前主图上显示操作。二者共用相册选图和取景流程。 */
"use client";

import { useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { Crop, ImagePlus, Images } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import type { CoverView, ShopPhoto } from "@/domain/shops";
import { CoverEditor } from "./cover-editor";
import { CoverFrame } from "./cover-frame";
import { PhotoActions } from "./photo-actions";
import { normalizedPhotoCategory, photoCategoryLabels, shopPhotoUrl } from "./store-gallery";
import actions from "./stores.module.css";
import styles from "./cover-picker.module.css";

/** 显式换图、只调整当前图、取消指定为三个独立动作。 */
export type CoverChange = { action: "assign" | "adjust"; photo: ShopPhoto } | { action: "auto" };

/** 选择器仅接收同一门店或项目的照片，当前展示图由相册按领域规则选出。 */
interface PickerProps {
  kind: "store" | "item";
  shopId: string;
  photos: ShopPhoto[];
  current?: ShopPhoto;
  assigned: boolean;
  disabled: boolean;
  hasPin?: boolean;
  onUpload: (file: File) => void;
  onApply: (change: CoverChange) => void;
  onView?: () => void;
}

/** 初次上传不强迫取景。更换时可直接选公开图，隐藏图必须单独确认公开。 */
export function CoverPicker({
  kind, shopId, photos, current, assigned, disabled, hasPin, onUpload, onApply, onView,
}: PickerProps): ReactElement {
  const fileInput = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const [hidden, setHidden] = useState<ShopPhoto>();
  const store = kind === "store";
  const title = store ? "门店封面" : "项目主图";
  const label = store ? "封面" : "主图";

  /** 文件控件支持放弃以后重新选同一张图，上传由相册统一管理进度与失败重试。 */
  function upload(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    setChoosing(false);
    onUpload(file);
  }

  /** 首次上传和项目仅有一张图时直接打开文件选择器。 */
  function selectFile(): void {
    fileInput.current?.click();
  }

  /** 选中后立即更新草稿，原图保留在原来的相册位置。 */
  function assign(photo: ShopPhoto): void {
    onApply({ action: "assign", photo });
    setHidden(undefined);
    setChoosing(false);
  }

  /** 单独调整取景不改变自动选择策略和可见性。 */
  function adjust(view: CoverView): void {
    if (current) onApply({ action: "adjust", photo: { ...current, coverView: view } });
  }

  /** 使用当前相册中的其他照片，也可上传新照片。 */
  function choose(): void {
    setChoosing(true);
  }

  /** 更换时不受外部相册分类筛选影响，候选图使用懒加载。 */
  function option(photo: ShopPhoto, index: number): ReactElement {
    const caption = photo.caption || photoCategoryLabels[normalizedPhotoCategory(photo.category)];
    return <button type="button" key={photo.id} className={styles.option} aria-haspopup={!photo.visible ? "dialog" : undefined}
      aria-label={`选择第 ${index + 1} 张照片 · ${caption}${photo.visible ? "" : " · 已隐藏"}`}
      onClick={/** 选择隐藏图后仍需确认公开。 */ (): void => photo.visible ? assign(photo) : setHidden(photo)}>
      <span className={styles.frame} data-kind={kind}>
        <CoverFrame src={shopPhotoUrl(shopId, photo.id, true, true)} alt="" view={photo.coverView} loading="lazy" />
        {photo.id === current?.id && <span className={styles.badge}>当前{label}</span>}
        {!photo.visible && <span className={styles.badge}>已隐藏</span>}
      </span>
      {photo.caption && <span className={styles.name}>{photo.caption}</span>}
    </button>;
  }

  const input = <input ref={fileInput} type="file" aria-label={"上传" + title} hidden disabled={disabled}
    accept="image/jpeg,image/png,image/webp" onChange={upload} />;
  const reset = { label: "恢复自动", onSelect: /** 只撤销指定。 */ (): void => onApply({ action: "auto" }) };
  return <>
    {store ? <section className={styles.picker} aria-label={title}>
      {current ? <button type="button" className={styles.frame} aria-label="查看门店封面" onClick={onView} aria-haspopup="dialog">
        <CoverFrame src={shopPhotoUrl(shopId, current.id, true, true)} alt="门店封面预览" view={current.coverView} loading="lazy" />
      </button> : <button type="button" className={styles.empty} onClick={selectFile} disabled={disabled}>
        <ImagePlus size={21} aria-hidden="true" />上传封面
      </button>}
      <div className={styles.details}>
        <h3>{title}</h3>
        <div className={styles.tools}>
          {(current || photos.length > 0) && <button type="button" disabled={disabled} aria-haspopup="dialog"
            className={actions.textAction} onClick={choose}>
            <Images size={16} aria-hidden="true" />{current ? "更换封面" : "从相册选择"}
          </button>}
          {current && <button type="button" disabled={disabled} aria-haspopup="dialog" className={actions.textAction}
            aria-label="调整封面取景" onClick={/** 仅编辑已经展示的封面。 */ (): void => setAdjusting(true)}>
            <Crop size={15} aria-hidden="true" />调整取景
          </button>}
          {assigned && <PhotoActions kind="cover" label="封面更多操作" disabled={disabled} actions={[reset]} />}
        </div>
      </div>
    </section> : <PhotoActions kind="main" label="主图设置" disabled={disabled} actions={[
      { label: "更换主图", onSelect: photos.length > 1 ? choose : selectFile },
      { label: "调整主图取景", onSelect: /** 在当前主图上单独取景。 */ (): void => setAdjusting(true) },
      ...(assigned ? [reset] : []),
    ]} />}
    {!choosing && input}
    {choosing && <EditorDrawer title={(current ? "更换" : "选择") + title}
      onDismiss={/** 取消选图不修改外部草稿。 */ (): void => setChoosing(false)} cancelLabel="取消">
      {input}
      <div className={styles.options}>
        <button type="button" className={styles.empty} data-kind={kind} onClick={selectFile} disabled={disabled}>
          <ImagePlus size={21} aria-hidden="true" />上传新照片
        </button>
        {photos.map(option)}
      </div>
      {hidden && <ConfirmDialog title={"公开照片并设为" + label + "？"} confirmLabel={"公开并设为" + label}
        onCancel={/** 返回当前选图列表。 */ (): void => setHidden(undefined)}
        onConfirm={/** 只在确认后公开此图。 */ (): void => assign(hidden)}>
        保存门店后，顾客也能在{store ? "门店相册" : "项目照片"}中看到这张照片。
      </ConfirmDialog>}
    </EditorDrawer>}
    {adjusting && current && <CoverEditor autoOpen kind={kind} src={shopPhotoUrl(shopId, current.id, false, true)} view={current.coverView}
      hasPin={hasPin} photoCount={photos.filter(/** 取景预览数量仅统计公开照片。 */ (photo): boolean => photo.visible).length}
      onApply={adjust} onDismiss={/** 关闭本次取景。 */ (): void => setAdjusting(false)} />}
  </>;
}
