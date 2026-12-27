/** 门店和评价项目的图片编辑区。文件先私有暂存，表单保存后才会更新可见相册。 */
"use client";

import { useEffect, useRef, useState } from "react";
import type { ShopPhoto } from "@/domain/shops";
import { ArrowDown, ArrowUp, ImagePlus, Trash2 } from "lucide-react";
import { EditorDrawer } from "./editor-drawer";
import { CoverEditor } from "./cover-editor";
import { CoverFrame } from "./cover-frame";
import { normalizedPhotoCategory, selectShopCover } from "./store-gallery";
import styles from "./stores.module.css";
import layout from "./catalog-album.module.css";

/** 注册封面和相册使用同一个带经营者授权的上传入口。 */
export async function uploadShopPhoto(shopId: string, file: File): Promise<ShopPhoto> {
  const form = new FormData();
  form.set("file", file);
  const response = await fetch(`/api/merchant/shops/${encodeURIComponent(shopId)}/photos`, { method: "POST", body: form });
  const data = await response.json().catch(() => ({})) as { photo?: ShopPhoto; error?: string };
  if (!response.ok || !data.photo) throw new Error(data.error || "照片上传失败，请重试。");
  return data.photo;
}

interface EditorProps {
  shopId: string;
  itemId: string | null;
  photos: ShopPhoto[];
  onChange: (photos: ShopPhoto[]) => void;
  disabled?: boolean;
  hasPin?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
}

const groups: Record<ShopPhoto["category"], string> = {
  exterior: "门店外观", interior: "店内环境", facility: "工作区/设施", kitchen: "工作区/设施", other: "其他", item: "项目图片",
};

/** 维护单一归属下的照片顺序与公开范围，上传失败时仅重试失败的文件。 */
export function ShopPhotoEditor({ shopId, itemId, photos, onChange, disabled, hasPin, onUploadingChange }: EditorProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const latest = useRef(photos);
  useEffect(() => { latest.current = photos; }, [photos]);
  const [progress, setProgress] = useState("");
  const [failures, setFailures] = useState<Array<{ file: File; message: string }>>([]);
  const [category, setCategory] = useState<ShopPhoto["category"] | "all">("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const selection = photos.filter((photo) => photo.itemId === itemId);
  const visible = selection.map((photo, index) => ({ photo, position: index + 1 }))
    .filter(({ photo }) => category === "all" || normalizedPhotoCategory(photo.category) === category);
  const index = selection.findIndex((photo) => photo.id === editingId);
  const active = selection[index];
  const firstPublicId = selection.find((photo) => photo.visible)?.id;
  const cover = itemId === null ? selectShopCover(selection) : undefined;
  const automatic = active?.cover ? selectShopCover(selection.map(photo => ({ ...photo, cover: false }))) : undefined;
  const photoLabel = (photo: ShopPhoto) => `第 ${selection.findIndex(entry => entry.id === photo.id) + 1} 张${photo.caption ? "「" + photo.caption + "」" : ""}`;
  const locked = Boolean(disabled || progress);
  const target = itemId === null ? "门店" : "项目";
  const name = itemId === null ? "门店相册" : "项目照片";
  const source = `/api/merchant/shops/${encodeURIComponent(shopId)}/photos/`;

  async function add(incoming: File[]) {
    if (!incoming.length || disabled || sending.current) return;
    sending.current = true;
    const added: ShopPhoto[] = [];
    const failed: typeof failures = [];
    setFailures([]);
    onUploadingChange?.(true);
    try {
      for (const [position, file] of incoming.entries()) {
        setProgress(`上传中 ${position + 1}/${incoming.length}`);
        try {
          const photo = await uploadShopPhoto(shopId, file);
          added.push({ ...photo, itemId, category: itemId ? "item" : category === "all" ? "exterior" : normalizedPhotoCategory(category) });
        } catch (cause) { failed.push({ file, message: cause instanceof Error ? cause.message : "上传失败" }); }
      }
      if (added.length) onChange([...latest.current, ...added]);
      setFailures(failed);
    } finally {
      sending.current = false;
      setProgress("");
      onUploadingChange?.(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function change(id: string, fields: Partial<ShopPhoto>) {
    onChange(photos.map((photo) => {
      if (photo.id === id) return { ...photo, ...fields };
      return fields.cover && photo.cover ? { ...photo, cover: false } : photo;
    }));
  }

  function move(shift: number) {
    const other = selection[index + shift];
    if (!active || !other) return;
    onChange(photos.map((photo) => {
      if (photo.id === active.id) return other;
      if (photo.id === other.id) return active;
      return photo;
    }));
  }

  return <section className={itemId ? layout.objectAlbum : layout.panel} aria-label={`${target}照片编辑`}>
    <header className={layout.panelHead}>
      <div><h2>{name} <span className={layout.count}>({selection.length})</span></h2>
        <p>在照片详情中选择相册展示或用于碰卡出片，保存门店后生效。</p></div>
      <button type="button" disabled={locked} onClick={() => fileInput.current?.click()} className={itemId ? "b-button-secondary" : "b-button-primary"}>
        <ImagePlus size={16} aria-hidden="true" />{progress || "上传照片"}
      </button>
      <input ref={fileInput} aria-label={`上传${target}照片`} type="file" accept="image/jpeg,image/png,image/webp"
        hidden multiple disabled={locked} onChange={(event) => void add(Array.from(event.currentTarget.files ?? []))} />
    </header>
    {progress && <p className={layout.message} role="status">{progress}</p>}
    {failures.length > 0 && <div className={layout.alert} role="alert">
      {failures.map(({ file, message }, position) => <p key={position}>{file.name} · {message}</p>)}
      <button className={layout.textButton} type="button" disabled={locked} onClick={() => void add(failures.map((failure) => failure.file))}>重试失败照片</button>
    </div>}
    {!itemId && selection.length > 0 && <div className={layout.toolbar}>
      <select className={layout.select} aria-label="按照片分类筛选" value={category} disabled={locked} onChange={(event) => setCategory(event.target.value as typeof category)}>
        <option value="all">全部分类</option>{(["exterior", "interior", "facility", "other"] as const).map((group) => <option key={group} value={group}>{groups[group]}</option>)}
      </select>
    </div>}
    {visible.length ? <div className={layout.gallery}>{visible.map(({ photo, position }) => (
      <button className={layout.tile} key={photo.id} disabled={locked} type="button" aria-label={`编辑第 ${position} 张${target}照片`} onClick={() => setEditingId(photo.id)}>
        <span className={layout.photoThumb} style={photo === cover ? { aspectRatio: "16 / 9" } : undefined}>
          {photo === cover ? <CoverFrame loading="lazy" src={source + photo.id + "?size=thumb"}
            view={photo.coverView} alt={photo.caption || groups[normalizedPhotoCategory(photo.category)]} /> :
            /* eslint-disable-next-line @next/next/no-img-element -- 私有缩略图需要携带经营者凭证。 */
            <img loading="lazy" alt={photo.caption || groups[normalizedPhotoCategory(photo.category)]} src={source + photo.id + "?size=thumb"} />}
          {photo === cover && <span className={layout.coverBadge}>{photo.cover ? "当前封面" : "当前封面 · 自动"}</span>}
          {itemId && photo.id === firstPublicId && <span className={layout.coverBadge}>主图</span>}
        </span>
        <span className={layout.caption}><strong>{photo.caption || `${groups[normalizedPhotoCategory(photo.category)]} · ${position}`}</strong>
          <span className={layout.visibility} data-public={photo.visible}>{photo.visible ? "对顾客展示" : photo.a2Enabled ? "仅用于出片" : "仅后台可见"}</span></span>
      </button>
    ))}</div> : <div className={layout.empty}>
      <p>{selection.length ? "此分类下暂无照片" : `尚未添加${target}照片`}</p>
      {selection.length ? <button type="button" className={layout.textButton} onClick={() => setCategory("all")}>清除筛选</button> : <small>支持多选 JPG、PNG、WebP，单张最多 25 MiB。</small>}
    </div>}
    {active && <EditorDrawer title={`第 ${index + 1} 张${target}照片`} onDismiss={() => setEditingId(null)} locked={locked}
      footer={<button type="button" className={styles.subtleDanger} aria-label={`移除第 ${index + 1} 张照片`} onClick={() => {
        setEditingId(null);
        onChange(photos.filter((photo) => photo.id !== active.id));
      }}><Trash2 size={15} />移除照片</button>}>
      {/* eslint-disable-next-line @next/next/no-img-element -- 原图通过当前经营者的受权请求读取。 */}
      <img className={layout.fullPhoto} src={source + active.id} alt={active.caption || groups[normalizedPhotoCategory(active.category)]} />
      <div className={layout.formBlock}>
        <label className={styles.field}>照片说明<input value={active.caption} maxLength={160} placeholder="选填" onChange={(event) => change(active.id, { caption: event.target.value })} /></label>
        <div className={styles.grid}>
          {!itemId && <label className={styles.field}>照片分类<select value={normalizedPhotoCategory(active.category)} onChange={(event) => change(active.id, { category: event.target.value as ShopPhoto["category"] })}>
            {(["exterior", "interior", "facility", "other"] as const).map((group) => <option key={group} value={group}>{groups[group]}</option>)}
          </select></label>}
          <label className={styles.field}>拍摄日期<input type="date" value={active.takenOn} onChange={(event) => change(active.id, { takenOn: event.target.value })} /></label>
        </div>
        <label className={styles.field}>可见范围<select value={active.visible ? "public" : "private"} onChange={(event) => change(active.id,
          event.target.value === "public" ? { visible: true } : { visible: false, cover: false })}>
          <option value="private">仅后台可见</option><option value="public">对顾客展示</option>
        </select></label>
        <label className={layout.check}><input type="checkbox" checked={active.a2Enabled === true}
          onChange={(event) => change(active.id, { a2Enabled: event.target.checked })} />允许顾客用于碰卡出片</label>
        {active.a2Enabled && <label className={styles.field}>出片用途<select value={active.a2Role || "reference"}
          onChange={(event) => change(active.id, { a2Role: event.target.value as ShopPhoto["a2Role"] })}>
          <option value="reference">拍摄参考（项目或环境）</option><option value="logo">片尾品牌标识（原图叠加）</option>
        </select></label>}
        {!itemId && <label className={layout.check}><input type="checkbox" checked={active.cover} onChange={(event) => change(active.id,
          event.target.checked ? { cover: true, visible: true } : { cover: false })} />设为封面并对顾客展示</label>}
        {!itemId && <div className={styles.actions}>
          <CoverEditor src={source + active.id} view={active.coverView} disabled={locked} hasPin={hasPin}
            photoCount={selection.filter(photo => photo.visible || photo === active).length}
            onApply={coverView => change(active.id, { coverView })} />
          <small role="status">{automatic ? `取消指定后将自动使用${photoLabel(automatic)}作为封面。`
            : cover ? `当前封面为${photoLabel(cover)}${cover.cover ? "" : "（自动选取）"}。`
              : "当前没有公开的门店照片。"}调整取景不会更改可见范围。</small>
        </div>}
        <div className={styles.actions}>
          <span className={layout.count}>相册顺序 {index + 1} / {selection.length}</span>
          <button className={layout.iconButton} type="button" disabled={index === 0} aria-label={`前移第 ${index + 1} 张照片`} onClick={() => move(-1)}><ArrowUp size={16} /></button>
          <button className={layout.iconButton} type="button" disabled={index === selection.length - 1} aria-label={`后移第 ${index + 1} 张照片`} onClick={() => move(1)}><ArrowDown size={16} /></button>
        </div>
      </div>
    </EditorDrawer>}
  </section>;
}
