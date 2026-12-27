/**
 * 碰卡出片素材管理。沿用门店相册的文件和上传权限，仅在应用时向整店草稿提交本次授权。
 * 参考图沿用原有分类，品牌标识单独上传时默认不进入顾客主页。
 */
"use client";

import { useEffect, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { ImagePlus } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { SHOP_CATALOG_LIMITS, shopPhotoSchema, type ShopConfig, type ShopPhoto } from "@/domain/shops";
import { uploadShopPhoto } from "./photo-editor";
import { photoCategoryLabels, shopPhotoUrl, ShopPhotoViewer } from "./store-gallery";
import styles from "./stores.module.css";
import layout from "./a2-materials.module.css";

/** 应用开关由入口面板单独管理，抽屉只提交照片列表。 */
interface MaterialProps {
  shop: Pick<ShopConfig, "merchant" | "items" | "photos">;
  onApply: (photos: ShopPhoto[]) => void;
  onDismiss: () => void;
  onUploadingChange?: (uploading: boolean) => void;
}

/** 未授权与出片服务支持的两种用途。 */
type Usage = "off" | NonNullable<ShopPhoto["a2Role"]>;

/** 旧版未填写用途的已授权照片在出片服务中默认为参考图。 */
function usage(photo: ShopPhoto): Usage {
  return photo.a2Enabled ? photo.a2Role ?? "reference" : "off";
}

/** 只提交当前用途下可编辑的说明，撤销授权保留原角色，恢复旧值时保留缺省字段。 */
function materialPhoto(original: ShopPhoto, draft: ShopPhoto): ShopPhoto {
  if (original === draft) return original;
  const role = usage(draft);
  const caption = role === "reference" ? draft.caption.trim() : original.caption;
  if (role === usage(original)) return caption === original.caption ? original : { ...original, caption };
  return role === "off" ? { ...original, a2Enabled: false } : { ...original, a2Enabled: true, a2Role: role, caption };
}

/** 按整店照片的原始位置编辑用途，筛选仅影响当前展示。 */
export function A2Materials({ shop, onApply, onDismiss, onUploadingChange }: MaterialProps): ReactElement {
  const [draft, setDraft] = useState(shop.photos);
  const [logos, setLogos] = useState<ShopPhoto[]>([]);
  const [filter, setFilter] = useState("all");
  const [viewer, setViewer] = useState<{ id: string; photos: ShopPhoto[] }>();
  const [uploading, setUploading] = useState(false);
  const [failure, setFailure] = useState<{ file: File; message: string }>();
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const full = draft.length + logos.length >= SHOP_CATALOG_LIMITS.photos;
  const photos = draft.map(/** 从最初的配置还原未变动的属性。 */ (photo: ShopPhoto, index: number): ShopPhoto =>
    materialPhoto(shop.photos[index], photo));
  const dirty = !!logos.length || photos.some(/** 未实际变动时应用只关闭抽屉。 */ (photo: ShopPhoto, index: number): boolean =>
    photo !== shop.photos[index]);
  const names = new Map<string, string>();
  for (const item of shop.items) names.set(item.id, item.name || "未命名项目");
  const sources = new Set<string | null>();
  let references = 0;
  let brands = 0;
  for (const photo of draft) {
    sources.add(photo.itemId);
    if (usage(photo) === "reference") references++;
    if (usage(photo) === "logo") brands++;
  }

  useEffect(/** 整个门店页面卸载时取消仍在进行的上传。 */ () => {
    return /** 释放暂存请求。 */ (): void => { request.current?.abort(); };
  }, []);

  /** 只有明确上传的新标识默认授权，原相册及其封面不变。 */
  async function upload(file: File): Promise<void> {
    if (request.current || full) return;
    const controller = new AbortController();
    request.current = controller;
    setFailure(undefined);
    setUploading(true);
    onUploadingChange?.(true);
    try {
      const uploaded = await uploadShopPhoto(shop.merchant.id, file, controller.signal);
      if (!controller.signal.aborted) {
        setLogos([...logos, { ...uploaded, category: "other", itemId: null, visible: false, cover: false,
          a2Enabled: true, a2Role: "logo" }]);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setFailure({ file, message: cause instanceof Error ? cause.message : "请重试。" });
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setUploading(false);
        onUploadingChange?.(false);
      }
    }
  }

  /** 上传后可重新选择同一个文件，失败时也可直接重试。 */
  function pickFile(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) void upload(file);
  }

  /** 切换用途不改动照片的可见范围、分类或相册顺序。 */
  function choose(index: number, value: string): void {
    if (value === "off") setDraft(draft.with(index, { ...draft[index], a2Enabled: false }));
    else if (value === "reference" || value === "logo") {
      setDraft(draft.with(index, { ...draft[index], a2Enabled: true, a2Role: value }));
    }
  }

  /** 只有成功暂存且未撤销的标识会追加到整店相册末尾。 */
  function apply(): void {
    if (dirty) onApply([...photos, ...logos]);
    else onDismiss();
  }

  /** 列表与大图共用同一筛选范围，不改变照片原始位置。 */
  function matches(photo: ShopPhoto): boolean {
    if (filter === "all") return true;
    if (filter === "selected") return usage(photo) !== "off";
    return photo.itemId === null ? filter === "store" : filter === "item:" + photo.itemId;
  }

  /** 所有缩略图都走商家鉴权地址，只有点击后才读取当前原图。 */
  function thumbnail(photo: ShopPhoto, index: number, pending = false): ReactElement {
    return <button type="button" className={layout.thumb} aria-haspopup="dialog"
      aria-label={"查看第 " + (index + 1) + (pending ? " 个新标识" : " 张素材照片")}
      onClick={/** 只浏览当前分组的素材。 */ (): void =>
        setViewer({ id: photo.id, photos: pending ? logos : draft.filter(matches) })}>
      {/* eslint-disable-next-line @next/next/no-img-element -- 商家私有缩略图依赖当前会话。 */}
      <img alt="" loading="lazy" src={shopPhotoUrl(shop.merchant.id, photo.id, true, true)} />
    </button>;
  }

  /** 选择素材时同时标明照片来源和主页状态，说明仅供参考图编辑。 */
  function row(photo: ShopPhoto, index: number): ReactElement | null {
    if (!matches(photo)) return null;
    const role = usage(photo);
    const label = "第 " + (index + 1) + " 张照片的";
    const source = photo.itemId ? names.get(photo.itemId) : photoCategoryLabels[photo.category];
    return <div key={photo.id} className={layout.row} data-selected={role !== "off"}>
      {thumbnail(photo, index)}
      <div className={layout.identity}>
        <strong>{source}</strong>
        <small>{photo.itemId ? "项目" : "门店"} · {photo.visible ? "主页展示" : "主页隐藏"}</small>
      </div>
      <div className={styles.field}>
        <select aria-label={label + "出片用途"} value={role}
          onChange={/** 仅修改本行照片的授权。 */ (event: ChangeEvent<HTMLSelectElement>): void => choose(index, event.target.value)}>
          <option value="off">不用于出片</option>
          <option value="reference">出片参考</option>
          <option value="logo">品牌标识</option>
        </select>
      </div>
      {role === "reference" && <div className={styles.field + " " + layout.caption}>
        <input aria-label={label + "素材说明"} placeholder="素材说明（选填，顾客可见）" value={photo.caption}
          maxLength={shopPhotoSchema.shape.caption.maxLength ?? undefined}
          onChange={/** 复用出片服务读取的照片说明。 */ (event: ChangeEvent<HTMLInputElement>): void =>
            setDraft(draft.with(index, { ...photo, caption: event.target.value }))} />
      </div>}
    </div>;
  }

  return <EditorDrawer title="出片素材" onDismiss={onDismiss} dirty={dirty} locked={uploading} onApply={apply}>
    <div className={layout.head}>
      <h3>参考图 {references} 张 · 品牌标识 {brands + logos.length} 张</h3>
      <button type="button" disabled={full || uploading} className="b-button-secondary" title="JPG、PNG、WebP，单张最多 25 MiB"
        onClick={/** 打开独立的标识选择器。 */ (): void => input.current?.click()}>
        <ImagePlus size={16} aria-hidden="true" />上传品牌标识
      </button>
      <input hidden type="file" aria-label="选择品牌标识文件" accept="image/jpeg,image/png,image/webp" ref={input}
        disabled={full || uploading} onChange={pickFile} />
    </div>
    {full ? <p className={styles.hint}>照片已达全店上限，请先移除部分照片。</p> :
      <p className={styles.hint}>新上传的标识仅供出片，主页不展示。</p>}
    {uploading && <p role="status" className={styles.notice}>正在上传品牌标识…</p>}
    {failure && <div className={styles.error} role="alert">{failure.file.name} · {failure.message}{" "}
      <button type="button" className={styles.textAction}
        onClick={/** 失败时仅重新发送这一个文件。 */ (): void => { void upload(failure.file); }}>重试上传</button>
    </div>}
    {!!logos.length && <div className={layout.list}>
      {logos.map(/** 尚未应用的上传可直接撤回，不影响既有照片。 */ (photo: ShopPhoto, index: number): ReactElement =>
        <div key={photo.id} className={layout.row}>
          {thumbnail(photo, index, true)}
          <div className={layout.identity}><strong>品牌标识</strong><small>本次上传 · 主页隐藏</small></div>
          <button type="button" disabled={uploading} className={styles.subtleDanger} aria-label={"移除第 " + (index + 1) + " 个新标识"}
            onClick={/** 仅放弃本次暂存的标识。 */ (): void => setLogos(logos.toSpliced(index, 1))}>移除</button>
        </div>)}
    </div>}
    {draft.length ? <section className={layout.list} aria-label="相册照片">
      <div className={layout.head}>
        <h3>相册照片</h3>
        <div className={styles.field}>
          <select aria-label="筛选素材来源" value={filter}
            onChange={/** 切换范围时保留已选用途。 */ (event: ChangeEvent<HTMLSelectElement>): void => setFilter(event.target.value)}>
            <option value="all">全部照片</option>
            <option value="selected">仅看已选</option>
            {sources.has(null) && <option value="store">门店相册</option>}
            {Array.from(sources, /** 项目按相册首次出现的顺序列出。 */ (id: string | null): ReactElement | null =>
              id ? <option key={id} value={"item:" + id}>项目 · {names.get(id)}</option> : null)}
          </select>
        </div>
      </div>
      {filter === "selected" && !references && !brands && <p className={layout.empty}>尚未选择相册照片</p>}
      {draft.map(row)}
    </section> : <p className={layout.empty}>可在门店相册或本店项目中添加参考图。</p>}
    {viewer && <ShopPhotoViewer shopId={shop.merchant.id} photos={viewer.photos} initialId={viewer.id}
      title="查看素材" preview includeHidden trackBack={false}
      onDismiss={/** 关闭大图后保留素材筛选和未应用的修改。 */ (): void => setViewer(undefined)} />}
  </EditorDrawer>;
}
