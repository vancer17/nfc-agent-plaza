/** 门店与项目的相册共用多选上传、分类和批量管理。私有暂存成功后仅更新所属编辑草稿。 */
"use client";

import { useEffect, useId, useRef, useState, type ChangeEvent, type DragEvent, type ReactElement } from "react";
import { Check, ImagePlus, Trash2 } from "lucide-react";
import { selectItemCover, selectShopCover, SHOP_CATALOG_LIMITS, shopPhotoSchema, type ShopPhoto } from "@/domain/shops";
import { CoverFrame } from "./cover-frame";
import { CoverPicker, type CoverChange } from "./cover-picker";
import { normalizedPhotoCategory, photoCategoryLabels, shopPhotoUrl, ShopPhotoViewer } from "./store-gallery";
import { PhotoActions } from "./photo-actions";
import { BatchPhotoDrawer, RemovePhotosDialog, setPhotoVisible, storeCategories } from "./photo-drawer";
import styles from "./stores.module.css";
import layout from "./catalog-album.module.css";

/** 注册封面和相册使用同一个带经营者授权的上传入口。 */
export async function uploadShopPhoto(shopId: string, file: File, signal?: AbortSignal): Promise<ShopPhoto> {
  const form = new FormData();
  form.set("file", file);
  const timeout = AbortSignal.timeout(120_000);
  const response = await fetch(`/api/merchant/shops/${encodeURIComponent(shopId)}/photos`, {
    method: "POST", body: form, signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  const data: unknown = await response.json().catch(/** 非 JSON 错误统一走失败显示。 */ (): null => null);
  if (response.ok && data && typeof data === "object" && "photo" in data) {
    const result = shopPhotoSchema.safeParse(data.photo);
    if (result.success) return result.data;
  }
  throw new Error(data && typeof data === "object" && "error" in data && typeof data.error === "string"
    ? data.error : "照片上传失败，请重试。");
}

/** 相册接收全量照片，但只展示和操作当前项目或门店的照片。 */
interface EditorProps {
  shopId: string;
  itemId: string | null;
  photos: ShopPhoto[];
  onChange: (photos: ShopPhoto[]) => void;
  mainPhotoId?: string | null;
  onMainPhotoChange?: (id: string | null) => void;
  disabled?: boolean;
  hasPin?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
}

/** 保留首次上传时的目标分类，重试不随当前筛选条件改变。 */
interface Upload {
  file: File;
  category: ShopPhoto["category"];
  message?: string;
}

/** 局部编辑和批量操作互斥，批量范围限定当前筛选结果。 */
export function ShopPhotoEditor({
  shopId, itemId, photos, onChange, disabled, hasPin, onUploadingChange, mainPhotoId = null, onMainPhotoChange,
}: EditorProps): ReactElement {
  const fileInput = useRef<HTMLInputElement>(null);
  const badgeId = useId();
  const sending = useRef<AbortController | null>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState("");
  const [failures, setFailures] = useState<Upload[]>([]);
  const [coverFailure, setCoverFailure] = useState<Upload>();
  const [category, setCategory] = useState<(typeof storeCategories)[number] | "all">("all");
  const [viewer, setViewer] = useState<{ id: string; list: ShopPhoto[] }>();
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [batch, setBatch] = useState<{ action: "edit" | "category" | "remove"; ids: Set<string> }>();
  const selection = photos.filter(/** 限定相册归属。 */ (photo: ShopPhoto): boolean => photo.itemId === itemId);
  const categories = new Set(selection.map(/** 筛选只展示已有分类及仍在使用的空分类。 */ (photo) =>
    normalizedPhotoCategory(photo.category)));
  const showFilter = itemId === null && (category !== "all" || categories.size > 1);
  const visible = selection.filter(
    /** 旧分类按统一的展示分类筛选。 */
    (photo: ShopPhoto): boolean => category === "all" || normalizedPhotoCategory(photo.category) === category,
  );
  const cover = itemId === null ? selectShopCover(selection) : selectItemCover(selection, { id: itemId, mainPhotoId });
  const assigned = Boolean(cover && (itemId === null ? cover.cover : cover.id === mainPhotoId));
  const coverLabel = itemId === null ? "封面" : "主图";
  const uploadCategory = itemId ? "item" : category === "all" ? "other" : category;
  const locked = Boolean(disabled || progress);
  const target = itemId === null ? "门店" : "项目";
  const name = itemId === null ? "门店相册" : "项目照片";

  useEffect(
    /** 离开当前编辑对象时终止尚未完成的上传。 */
    () => /** 释放上传请求。 */ (): void => { sending.current?.abort(); },
    [],
  );

  /** 单张、批量隐藏或删除主图时，清除失效的显式指定并回退到自动选择。 */
  function commit(next: ShopPhoto[], main = mainPhotoId): void {
    if (itemId !== null) {
      const valid = main && selectItemCover(next, { id: itemId, mainPhotoId: main })?.id === main ? main : null;
      if (valid !== mainPhotoId) onMainPhotoChange?.(valid);
    }
    if (next !== photos) onChange(next);
  }

  /** 恢复自动或单独调整取景不改变可见性。指定新图保留原图、相册顺序和出片授权。 */
  function applyCover(change: CoverChange): void {
    const store = itemId === null;
    if (change.action === "auto") {
      if (!store) { onMainPhotoChange?.(null); return; }
      onChange(photos.map(/** 仅撤销门店指定封面。 */ (entry): ShopPhoto =>
        entry.itemId === null && entry.cover ? { ...entry, cover: false } : entry));
      return;
    }
    const { photo, action } = change;
    const assign = action === "assign";
    if (assign && photo.visible && photos.includes(photo) && (!store || photo.cover)) {
      if (!store) commit(photos, photo.id);
      return;
    }
    const chosen = assign ? { ...photo, visible: true, cover: store } : photo;
    const next = photos.map(/** 只改目标图及被替换的门店封面。 */ (entry): ShopPhoto => {
      if (entry.id === chosen.id) return chosen;
      return assign && store && entry.itemId === null && entry.cover ? { ...entry, cover: false } : entry;
    });
    if (!next.includes(chosen)) next.push(chosen);
    commit(next, assign && !store ? chosen.id : mainPhotoId);
  }

  /** 上传文件仍在服务器私有暂存。新照片默认在本地草稿公开，普通相册只追加成功项。 */
  async function add(incoming: Upload[], mode: "album" | "retry" | "cover" = "album"): Promise<void> {
    if (!incoming.length || disabled || sending.current || selected) return;
    const controller = new AbortController();
    sending.current = controller;
    const added = [...photos];
    const failed = mode === "album" ? [...failures] : [];
    if (mode === "retry") setFailures([]);
    if (mode === "cover") setCoverFailure(undefined);
    onUploadingChange?.(true);
    try {
      for (const [position, entry] of incoming.entries()) {
        if (controller.signal.aborted) return;
        if (added.length >= SHOP_CATALOG_LIMITS.photos) {
          failed.push({ ...entry, message: "相册数量已达上限，请先移除部分照片。" });
          continue;
        }
        setProgress(`正在上传 ${position + 1}/${incoming.length}`);
        try {
          const photo = await uploadShopPhoto(shopId, entry.file, controller.signal);
          if (controller.signal.aborted) return;
          const pending = { ...photo, itemId, category: entry.category, visible: true, cover: false, a2Enabled: false };
          if (mode === "cover") applyCover({ action: "assign", photo: pending });
          else added.push(pending);
        } catch (cause) {
          failed.push({ ...entry, message: cause instanceof Error ? cause.message : "上传失败" });
        }
      }
      if (controller.signal.aborted) return;
      if (added.length > photos.length) onChange(added);
      if (mode === "cover") setCoverFailure(failed[0]);
      else setFailures(failed);
    } finally {
      sending.current = null;
      if (!controller.signal.aborted) {
        setProgress("");
        onUploadingChange?.(false);
        if (fileInput.current) fileInput.current.value = "";
      }
    }
  }

  /** 拖放与文件选择共用同一入口，上传位置继承当前筛选分类。 */
  function upload(files: FileList | null): void {
    if (!files) return;
    void add(Array.from(files, /** 记录每张照片原定分类。 */ (file: File): Upload => ({ file, category: uploadCategory })));
  }

  /** 整个网格接受文件，拖动已有缩略图和批量选择期间不触发上传。 */
  function drag(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    if (!locked && !selected && event.dataTransfer.types.includes("Files")) setDragging(true);
  }

  /** 指针移到另一张图时保持高亮，移出相册后消除高亮。 */
  function leave(event: DragEvent<HTMLDivElement>): void {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
  }

  /** 从拖放操作提取原始文件列表，格式最终由服务端解码校验。 */
  function drop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    if (!locked && !selected) upload(event.dataTransfer.files);
  }

  /** 切换相册分类时取消批量选择，防止影响不可见的项目。 */
  function chooseCategory(event: ChangeEvent<HTMLSelectElement>): void {
    setSelected(null);
    for (const group of storeCategories) if (group === event.target.value) { setCategory(group); return; }
    setCategory("all");
  }

  /** 只在点击后加载当前原图，前后翻页沿用当前分类。批量模式则点选图卡。 */
  function choosePhoto(photo: ShopPhoto): void {
    if (!selected) { setViewer({ id: photo.id, list: visible }); return; }
    const ids = new Set(selected);
    if (ids.has(photo.id)) ids.delete(photo.id);
    else ids.add(photo.id);
    setSelected(ids);
  }

  /** 仅选择当前分类中显示的照片。 */
  function toggleAll(): void {
    const ids = new Set<string>();
    if (selected?.size !== visible.length) for (const photo of visible) ids.add(photo.id);
    setSelected(ids);
  }

  /** 批量更新后退出选择模式，父级决定写入项目或门店草稿。 */
  function applyBatch(next: ShopPhoto[]): void {
    setSelected(null);
    commit(next);
  }

  /** 关闭批量操作，取消编辑时保留选择。 */
  function closeBatch(): void {
    setBatch(undefined);
  }

  /** 单图显隐无需进入编辑层，隐藏当前指定图时沿用批量操作的回退规则。 */
  function toggleVisibility(photo: ShopPhoto): void {
    commit(photos.map(/** 只修改当前图的可见范围。 */ (entry): ShopPhoto =>
      entry.id === photo.id ? setPhotoVisible(entry, !entry.visible) : entry));
  }

  /** 门店只显示一个封面区，项目只在当前主图的角标挂载同一选图入口。 */
  function picker(): ReactElement {
    return <CoverPicker kind={itemId ? "item" : "store"} shopId={shopId} photos={selection}
      current={cover} assigned={assigned} disabled={locked} hasPin={hasPin} onApply={applyCover}
      onView={/** 封面可能不在当前分类中，按门店完整相册浏览。 */ (): void => {
        if (cover) setViewer({ id: cover.id, list: selection });
      }}
      onUpload={/** 失败重试保留目标分类和封面用途。 */ (file: File): void => {
        void add([{ file, category: uploadCategory }], "cover");
      }} />;
  }

  /** 门店封面角标只说明当前选择，项目主图角标才提供设置。 */
  function tile(photo: ShopPhoto): ReactElement {
    const position = selection.indexOf(photo) + 1;
    const caption = photo.caption || photoCategoryLabels[normalizedPhotoCategory(photo.category)];
    const thumb = shopPhotoUrl(shopId, photo.id, true, true);
    const label = `第 ${position} 张${target}照片`;
    const main = itemId !== null && photo === cover;
    const badge = !photo.visible ? "已隐藏" : itemId === null && photo === cover ? "封面" : undefined;
    return <div key={photo.id} className={layout.tile} data-selected={selected?.has(photo.id)}>
      <button className={layout.photoThumb} disabled={locked} type="button" aria-label={(selected ? "选择" : "查看") + label}
        aria-describedby={badge ? badgeId + position : undefined} aria-pressed={selected?.has(photo.id)}
        aria-haspopup={selected ? undefined : "dialog"} title={caption}
        onClick={/** 普通模式看完整照片。 */ (): void => choosePhoto(photo)}>
        {main ? <CoverFrame loading="lazy" src={thumb} view={photo.coverView} alt={caption} /> :
          /* eslint-disable-next-line @next/next/no-img-element -- 私有缩略图需要携带经营者凭证。 */
          <img loading="lazy" decoding="async" alt={caption} src={thumb} />}
        {badge && <span className={layout.photoBadge} id={badgeId + position}>{badge}</span>}
        {selected && <span className={layout.mark}>{selected.has(photo.id) && <Check size={15} />}</span>}
      </button>
      {!selected && main && picker()}
      {!selected && <PhotoActions kind="photo" label={label + "更多操作"} disabled={locked} actions={[
        ...(itemId === null ? [{ label: "更改分类", onSelect: /** 只修改这一张的分类。 */ (): void =>
          setBatch({ action: "category", ids: new Set([photo.id]) }) }] : []),
        { label: photo.visible ? "隐藏照片" : "公开照片", onSelect: /** 直接更新草稿显隐。 */ (): void => toggleVisibility(photo) },
        { label: "移除照片", danger: true, onSelect: /** 移除前明确提示影响。 */ (): void =>
          setBatch({ action: "remove", ids: new Set([photo.id]) }) },
      ]} />}
    </div>;
  }

  return <section className={itemId ? layout.objectAlbum : layout.panel} aria-label={`${target}照片编辑`}>
    {!selected && itemId === null && picker()}
    {coverFailure && <div className={layout.alert} role="alert">
      {coverFailure.file.name} · {coverFailure.message}
      <div className={styles.actions}>
        <button type="button" className={layout.textButton} disabled={locked || Boolean(selected)}
          onClick={/** 只重试单独上传的候选图。 */ (): void => { void add([coverFailure], "cover"); }}>重试上传{coverLabel}</button>
        <button type="button" className={styles.textAction} disabled={locked}
          onClick={/** 释放未成功的候选图。 */ (): void => setCoverFailure(undefined)}>取消</button>
      </div>
    </div>}
    <header className={`${layout.panelHead} ${layout.albumHead}`}>
      <h2>{name} <span className={layout.count}>({selection.length})</span></h2>
      {showFilter && <select className={layout.select} aria-label="按照片分类筛选" value={category} disabled={locked} onChange={chooseCategory}>
        <option value="all">全部分类</option>{storeCategories.map(
          /** 保留已筛选的分类，移除该类最后一张照片后仍可切回全部。 */
          (group): ReactElement | null => categories.has(group) || group === category
            ? <option key={group} value={group}>{photoCategoryLabels[group]}</option> : null,
        )}
      </select>}
      {selection.length > 0 && <button type="button" className="b-button-secondary" disabled={locked || !visible.length}
        onClick={/** 进出批量选择。 */ (): void => setSelected(selected ? null : new Set())}>{selected ? "取消选择" : "批量管理"}</button>}
    </header>
    <input ref={fileInput} aria-label={`上传${target}照片`} type="file" accept="image/jpeg,image/png,image/webp"
      hidden multiple disabled={locked || Boolean(selected)}
      onChange={/** 上传选定文件。 */ (event: ChangeEvent<HTMLInputElement>): void => upload(event.currentTarget.files)} />
    {progress && <p className={layout.message} role="status">{progress}</p>}
    {failures.length > 0 && <div className={layout.alert} role="alert">
      {failures.map(/** 列出每个失败文件的原因。 */ ({ file, message }: Upload, position: number): ReactElement =>
        <p key={position}>{file.name} · {message}</p>)}
      <div className={styles.actions}>
        <button className={layout.textButton} type="button" disabled={locked || Boolean(selected)}
          onClick={/** 仅重传失败文件。 */ (): void => { void add(failures, "retry"); }}>重试失败照片</button>
        <button className={styles.textAction} type="button" disabled={locked}
          onClick={/** 释放未上传文件引用。 */ (): void => setFailures([])}>清除失败记录</button>
      </div>
    </div>}
    {selected && <div className={layout.toolbar}>
      <label className={layout.check}><input type="checkbox" checked={selected.size === visible.length} onChange={toggleAll} />全选当前列表</label>
      <span className={layout.count}>已选 {selected.size} 张</span>
      <button type="button" className={layout.textButton} disabled={!selected.size}
        onClick={/** 编辑所选图的分类和可见范围。 */ (): void => setBatch({ action: "edit", ids: selected })}>批量编辑</button>
      <button type="button" className={styles.subtleDanger} disabled={!selected.size}
        onClick={/** 批量移除前确认影响。 */ (): void => setBatch({ action: "remove", ids: selected })}><Trash2 size={15} />移除所选</button>
    </div>}
    <div className={selection.length ? layout.gallery : undefined} data-active={dragging}
      onDragOver={drag} onDragLeave={leave} onDrop={drop}>
      {visible.map(tile)}
      {!selected && <button type="button" className={layout.dropZone} disabled={locked}
        title="可拖放多张 JPG、PNG、WebP，单张最多 25 MiB，默认对顾客展示"
        onClick={/** 空相册和网格内添加共用文件选择器。 */ (): void => fileInput.current?.click()}>
        <ImagePlus size={22} aria-hidden="true" />
        <strong>{selection.length ? "添加照片" : "点击或拖放上传照片"}</strong>
        {!selection.length && <small>可多选，默认对顾客展示</small>}
      </button>}
      {category !== "all" && !visible.length && <div className={layout.noMatches}>
        <span>此分类下暂无照片</span>
        <button type="button" className={layout.textButton} onClick={/** 返回全部分类。 */ (): void => setCategory("all")}>清除筛选</button>
      </div>}
    </div>
    {viewer && <ShopPhotoViewer shopId={shopId} photos={viewer.list} initialId={viewer.id} title={name}
      preview includeHidden trackBack={false} onDismiss={/** 保留原相册滚动与筛选状态。 */ (): void => setViewer(undefined)} />}
    {batch && batch.action !== "remove" && <BatchPhotoDrawer photos={photos} selected={batch.ids} mainPhotoId={mainPhotoId}
      categoryOnly={batch.action === "category"} onChange={applyBatch} onDismiss={closeBatch} />}
    {batch?.action === "remove" && <RemovePhotosDialog photos={photos} selected={batch.ids} mainPhotoId={mainPhotoId}
      onChange={applyBatch} onDismiss={closeBatch} />}
  </section>;
}
