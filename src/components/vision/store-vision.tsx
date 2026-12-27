/** 经营者根据门店资料、清单或相册照片生成可编辑的候选项目和全店评价维度。 */
"use client";

import { useState } from "react";
import { Images, ScanLine } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { shopPhotoUrl } from "@/components/shops/store-gallery";
import { CATALOG_ITEM_TYPE_OPTIONS } from "@/domain/catalog-items";
import { SHOP_CATALOG_LIMITS, type ShopConfig } from "@/domain/shops";
import { storeSuggestionSchema, visionKey, type StoreProfile, type StoreSuggestion } from "@/domain/vision/schema";
import { createAnonymousId } from "@/lib/anonymous-id";
import form from "@/components/shops/stores.module.css";
import { PhotoInput } from "./photo-input";
import { useRecognition } from "./use-recognition";
import styles from "./vision.module.css";

interface StoreProps {
  shop: ShopConfig;
  onChange: (next: ShopConfig) => void;
  disabled?: boolean;
}

interface Candidates {
  items: (StoreSuggestion["items"][number] & { selected: boolean })[];
  dimensions: { name: string; selected: boolean }[];
}

function profileOf(shop: ShopConfig): StoreProfile {
  return {
    name: shop.merchant.name, description: shop.merchant.description,
    items: shop.items.map(item => item.name),
    dimensions: shop.facts.filter(fact => fact.itemId === null).map(fact => fact.label),
  };
}

/** 对照最新草稿重新检查编辑后的选项。重复时指出冲突，避免覆盖旧数据或吞掉用户修改。 */
function conflict(items: { name: string }[], existing: string[], label: string) {
  const names = new Set(existing.map(visionKey));
  for (const item of items) {
    const key = visionKey(item.name);
    if (!key) return "请填写" + label + "名称。";
    if (names.has(key)) return label + "「" + item.name + "」已存在，请修改或取消勾选。";
    names.add(key);
  }
}

function StoreVisionDrawer({ shop, onChange, onDismiss }: StoreProps & { onDismiss: () => void }) {
  const [file, setFile] = useState<File>();
  const [album, setAlbum] = useState(false);
  const [photoId, setPhotoId] = useState("");
  const [candidates, setCandidates] = useState<Candidates>();
  const endpoint = "/api/merchant/shops/" + encodeURIComponent(shop.merchant.id) + "/vision";
  const { busy, run, cancel, error, setError } = useRecognition(endpoint, storeSuggestionSchema);
  const selectedItems = candidates?.items.filter(item => item.selected) ?? [];
  const selectedDimensions = candidates?.dimensions.filter(item => item.selected) ?? [];

  function start() {
    const data = new FormData();
    data.set("profile", JSON.stringify(profileOf(shop)));
    if (photoId) data.set("photoId", photoId);
    void run(data, file, result => {
      if (!result.items.length && !result.dimensions.length) {
        setError("未识别到可新增的项目或维度，请更换图片或补充门店资料。");
        return;
      }
      setCandidates({
        items: result.items.map(item => ({ ...item, selected: true })),
        dimensions: result.dimensions.map(name => ({ name, selected: true })),
      });
    });
  }

  function apply() {
    const existing = profileOf(shop);
    const issue = conflict(selectedItems, existing.items, "项目") || conflict(selectedDimensions, existing.dimensions, "维度");
    if (issue) return setError(issue);
    if (!selectedItems.length && !selectedDimensions.length) return setError("请勾选要添加的项目或维度。");
    if (shop.items.length + selectedItems.length > SHOP_CATALOG_LIMITS.items ||
      shop.facts.length + selectedDimensions.length > SHOP_CATALOG_LIMITS.facts) {
      return setError("超出本店的项目或标签上限，请减少勾选数量。");
    }
    onChange({
      ...shop,
      items: [...shop.items, ...selectedItems.map(({ name, description, type }) => ({
        id: createAnonymousId(), merchantId: shop.merchant.id, name: name.trim(), description: description.trim(), type,
      }))],
      facts: [...shop.facts, ...selectedDimensions.map(({ name }) => ({
        id: createAnonymousId(), itemId: null, label: name.trim(), dimension: name.trim(), enabled: true,
      }))],
    });
    onDismiss();
  }

  function update(next: Candidates) {
    setCandidates(next);
    setError("");
  }

  return <EditorDrawer title="AI 识别项目和评价维度" onDismiss={onDismiss} dirty={!!candidates}
    onApply={candidates ? apply : undefined} error={error} cancelLabel="取消">
    {!candidates ? <>
      <div className={styles.stack}>
        <h3>门店资料</h3>
        <p className={styles.note}>{shop.merchant.name} · 已有 {shop.items.length} 个项目</p>
      </div>
      <div className={styles.stack}>
        <h3>补充图片（选填）</h3>
        <p className={styles.note}>可使用菜单、价目表、商品或场地照片。</p>
        <PhotoInput file={file} disabled={busy} onChange={image => {
          setFile(image);
          setAlbum(false);
          setPhotoId("");
          setError("");
        }}>
          {shop.photos.length > 0 &&
            <button type="button" className={styles.tool} disabled={busy} aria-pressed={album} onClick={() => {
              setAlbum(!album); setPhotoId(""); setFile(undefined); setError("");
            }}><Images size={17} aria-hidden="true" />门店相册</button>}
        </PhotoInput>
        {album && <div className={styles.album}>
          {shop.photos.map((photo, index) => <button key={photo.id} type="button" disabled={busy}
            aria-label={"选择照片 " + (index + 1) + (photo.caption ? " " + photo.caption : "")} aria-pressed={photoId === photo.id}
            onClick={() => { setPhotoId(photoId === photo.id ? "" : photo.id); setError(""); }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- 缩略图由经营者私有照片接口提供。 */}
            <img alt="" src={shopPhotoUrl(shop.merchant.id, photo.id, true, true)} loading="lazy" />
          </button>)}
        </div>}
      </div>
      <p className={styles.note}>识别时会将门店名称、简介、已有项目与全店标签、所选图片发送给 AI。请避开个人信息。</p>
      <div className={form.actions}>
        <button type="button" className="b-button-primary" disabled={busy || (album && !photoId)} onClick={start}>
          <ScanLine size={16} aria-hidden="true" />{busy ? "识别中…" : "开始识别"}
        </button>
        {busy && <button type="button" className={form.textAction} onClick={cancel}>取消识别</button>}
      </div>
    </> : <>
      <div className={form.titleRow}>
        <span className={styles.note}>核对后勾选需要添加的内容</span>
        <button type="button" className={form.textAction} onClick={() => {
          setCandidates(undefined); setError("");
        }}>重新选择资料</button>
      </div>
      {candidates.items.length > 0 && <div className={styles.stack}>
        <h3>本店项目 · 已选 {selectedItems.length}/{candidates.items.length}</h3>
        {candidates.items.map((item, index) => {
          const change = (value: Partial<typeof item>) =>
            update({ ...candidates, items: candidates.items.with(index, { ...item, ...value }) });
          return <div className={styles.item} key={index}>
            <input type="checkbox" aria-label={"添加项目 " + item.name} checked={item.selected}
              onChange={event => change({ selected: event.target.checked })} />
            <label className={form.field}><input aria-label={"项目名称 " + (index + 1)} value={item.name} maxLength={80}
              placeholder="项目名称" onChange={event => change({ name: event.target.value })} /></label>
            <label className={form.field}><select aria-label={"项目类型 " + (index + 1)} value={item.type}
              onChange={event => change({ type: event.target.value as typeof item.type })}>
              {CATALOG_ITEM_TYPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select></label>
            <label className={form.field}><input aria-label={"项目介绍 " + (index + 1)} maxLength={600}
              placeholder="项目介绍（选填）" value={item.description} onChange={event => change({ description: event.target.value })} /></label>
          </div>;
        })}
      </div>}
      {candidates.dimensions.length > 0 && <div className={styles.stack}>
        <h3>全店评价维度 · 已选 {selectedDimensions.length}/{candidates.dimensions.length}</h3>
        {candidates.dimensions.map((dimension, index) => {
          const change = (value: Partial<typeof dimension>) =>
            update({ ...candidates, dimensions: candidates.dimensions.with(index, { ...dimension, ...value }) });
          return <div className={styles.dimension} key={index}>
            <input type="checkbox" aria-label={"添加维度 " + dimension.name} checked={dimension.selected}
              onChange={event => change({ selected: event.target.checked })} />
            <label className={form.field}><input aria-label={"评价维度 " + (index + 1)} value={dimension.name}
              maxLength={40} placeholder="评价维度" onChange={event => change({ name: event.target.value })} /></label>
          </div>;
        })}
      </div>}
    </>}
  </EditorDrawer>;
}

export function StoreVision({ shop, onChange, disabled }: StoreProps) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="b-button-secondary" disabled={disabled} onClick={() => setOpen(true)}>
      <ScanLine size={16} aria-hidden="true" />AI 识别生成
    </button>
    {open && <StoreVisionDrawer shop={shop} onChange={onChange} onDismiss={() => setOpen(false)} />}
  </>;
}
