/** 单店管理工作台。保存整份配置后，顾客端才读取已生效的资料。 */
"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Eye } from "lucide-react";
import { isShopAppOpen, type ShopConfig } from "@/domain/shops";
import { EntryEditor } from "./entry-editor";
import { StorefrontLinks } from "./storefront-links";
import { EvaluationEditor } from "./evaluation-editor";
import { ShopPhotoEditor } from "./photo-editor";
import { ShopCover } from "./store-gallery";
import { StoreMapField } from "./store-map-field";
import { clearDraft, keepDraft, readDraft, type StoreDraft } from "./store-draft";
import { StoreDraftRecovery } from "./store-draft-recovery";
import { StorefrontPreview, storefrontStatusNote } from "./storefront-preview";
import { directoryQuery, getDirectoryFilters } from "./store-filters";
import { CATEGORY_LABELS, errorText, SHOP_ENDPOINT, shopRequest, STATUS_LABELS, writeShop } from "./shop-admin";
import styles from "./stores.module.css";
import layout from "./directory-editor.module.css";

const TABS = { info: "门店资料", catalog: "评价对象", album: "门店相册", entries: "应用与入口" } as const;
type Tab = keyof typeof TABS;

/** 保存前定位常见缺项，便于经营者在对应分区完成输入。 */
function incomplete(shop: ShopConfig): { tab: Tab; message: string } | null {
  if (!shop.merchant.name.trim()) return { tab: "info", message: "请填写门店名称。" };
  if (shop.items.some((item) => !item.name.trim())) return { tab: "catalog", message: "有评价对象尚未填写名称，请在对象列表中选择并补全。" };
  if (shop.facts.some((fact) => !fact.dimension.trim() || !fact.label.trim())) return { tab: "catalog", message: "请补全事实选项中的维度名称和顾客可选描述。" };
  if (shop.cards.some((card) => !card.pointLabel.trim())) return { tab: "entries", message: "请给每个顾客入口填写点位名称。" };
  if (shop.merchant.reviewTargets.some((target) => !URL.canParse(target.webUrl) || new URL(target.webUrl).protocol !== "https:")) return { tab: "entries", message: "请输入以 https:// 开头的有效平台地址，或清空未使用的平台。" };
  if (isShopAppOpen(shop, "a1") && !shop.facts.some((fact) => fact.itemId === null && fact.enabled)) return { tab: "catalog", message: "至少启用一个门店通用事实后即可开通到店评价。" };
  return null;
}

/** 先核验门店，再提供当前标签页的草稿。未上传完成的原始文件不写入存储。 */
export function StoreEditor({ id, draftKey }: { id: string; draftKey: string }) {
  const [saved, setSaved] = useState<ShopConfig | null>(null);
  const [shop, setShop] = useState<ShopConfig | null>(null);
  const [recovery, setRecovery] = useState<StoreDraft | null>(null);
  const [tab, setTab] = useState<Tab>("info");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [request, setRequest] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [directoryHref, setDirectoryHref] = useState("/merchant/stores");
  const saving = useRef(false);
  const dirty = !!shop && shop !== saved;

  useEffect(() => {
    const controller = new AbortController();
    shopRequest<{ shop: ShopConfig }>(SHOP_ENDPOINT + "/" + id, { signal: controller.signal })
      .then(({ shop }) => {
        if (controller.signal.aborted) return;
        setShop(shop);
        setSaved(shop);
        setRecovery(readDraft(draftKey, shop));
        setError("");
        setDirectoryHref("/merchant/stores" + directoryQuery(getDirectoryFilters(window.location.search)));
      })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return () => controller.abort();
  }, [id, request, draftKey]);

  // 浏览器后退和前进不会经过链接点击或 beforeunload，因此在编辑时保留草稿。
  useEffect(() => {
    if (!shop || recovery) return;
    if (dirty || uploading) keepDraft(draftKey, { shop, uploading });
    else clearDraft(draftKey);
  }, [draftKey, shop, dirty, uploading, recovery]);

  useEffect(() => {
    if (!dirty && !uploading && !busy) return;
    function guard(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    // Next.js 站内切换不触发 beforeunload。统一保护面包屑、工作台导航和品牌链接。
    function guardLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const { origin, pathname, search } = window.location;
      if (link.origin !== origin || (link.pathname === pathname && link.search === search)) return;
      const message = busy ? "正在保存门店配置，离开后将无法查看保存结果。仍要离开吗？"
        : uploading ? "照片仍在上传，离开后将丢失未保存的修改。仍要离开吗？"
        : "离开后将舍弃尚未保存的修改。仍要离开吗？";
      if (!window.confirm(message)) {
        event.preventDefault();
        event.stopPropagation();
      } else if (!busy) {
        clearDraft(draftKey);
      }
    }
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", guardLink, true);
    return () => {
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", guardLink, true);
    };
  }, [dirty, uploading, busy, draftKey]);

  const changePhotos = useCallback((photos: ShopConfig["photos"]) => {
    setShop((previous) => previous ? { ...previous, photos } : previous);
    setNotice("");
  }, []);

  function change(next: ShopConfig) {
    setShop(next);
    setNotice("");
    setError("");
  }

  async function save(status: ShopConfig["status"]) {
    if (!shop || saving.current || uploading) return;
    const next = { ...shop, status };
    const invalid = incomplete(next);
    if (invalid) { setTab(invalid.tab); setError(invalid.message); setNotice(""); return; }
    saving.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await writeShop(next);
      clearDraft(draftKey);
      setSaved(result);
      setShop(result);
      if (saved?.status !== "active" && status === "active") {
        setTab("entries");
        setNotice("门店已发布，可以分享顾客入口。");
      } else {
        setNotice(status === "paused" ? "门店已暂停，顾客入口已关闭。" : "门店配置已保存。");
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const previewButton = <button className="b-button-secondary" type="button" aria-haspopup="dialog" disabled={busy || uploading} onClick={() => setPreviewOpen(true)}>
    <Eye size={16} aria-hidden="true" />预览门店首页
  </button>;
  const previewNote = saved ? storefrontStatusNote(saved, dirty) : "";
  return <div className="b-workspace-page">
    <nav aria-label="当前位置" className={layout.breadcrumb}><span>经营管理</span><ChevronRight size={13} aria-hidden="true" />
      <Link href={directoryHref}>门店管理</Link>{saved && <><ChevronRight size={13} aria-hidden="true" /><span aria-current="page">{saved.merchant.name}</span></>}
    </nav>
    {!shop || !saved ? <section className={styles.panel}>
      <h1>门店配置</h1>{error ? <div role="alert" className={styles.error}>{error} <button type="button" className={styles.textAction} onClick={() => setRequest((n) => n + 1)}>重新读取</button></div> : <p role="status">正在读取门店资料…</p>}
    </section> : recovery ? <StoreDraftRecovery draft={recovery} saved={saved}
      onRestore={() => {
        setShop(recovery.shop);
        setRecovery(null);
        setNotice(recovery.uploading ? "已恢复表单，请重新选择未上传完成的照片。" : "已恢复上次未保存的修改。");
      }}
      onDiscard={() => { clearDraft(draftKey); setRecovery(null); }} /> : <>
      <header className={layout.detailHeader}><div className={styles.titleRow}><h1>{saved.merchant.name}</h1><span className={styles.status} data-state={saved.status}>{STATUS_LABELS[saved.status]}</span></div>
        <p>{CATEGORY_LABELS[saved.merchant.category]}<span aria-hidden="true"> · </span>{saved.cards.length} 个点位</p>
        {tab !== "info" && previewButton}
      </header>
      <StorefrontLinks shop={saved} dirty={dirty} />
      <div className={layout.tabs} role="group" aria-label="门店配置栏目">{(Object.keys(TABS) as Tab[]).map((key) => <button key={key} type="button" disabled={busy || uploading} aria-pressed={tab === key} onClick={() => setTab(key)}>{TABS[key]}</button>)}</div>
      <fieldset className={styles.content} disabled={busy}>
        {tab === "info" && <div className={layout.infoGrid}><section className={styles.panel}>
          <h2>基本资料</h2>
          <div className={styles.grid}>
            <label className={styles.field}>门店名称<input maxLength={80} value={shop.merchant.name} onChange={(e) => change({ ...shop, merchant: { ...shop.merchant, name: e.target.value } })} /></label>
            <label className={styles.field}>所属行业<input value={CATEGORY_LABELS[shop.merchant.category]} readOnly /></label>
          </div>
          <div className={styles.grid}>
            <label className={styles.field}>地址（选填）<input maxLength={200} value={shop.merchant.address} onChange={(e) => change({ ...shop, merchant: { ...shop.merchant, address: e.target.value } })} /></label>
            <label className={styles.field}>营业时间（选填）<input maxLength={100} value={shop.merchant.businessHours} onChange={(e) => change({ ...shop, merchant: { ...shop.merchant, businessHours: e.target.value } })} /></label>
          </div>
          <StoreMapField merchant={shop.merchant} savedAddress={saved.merchant.address} savedPin={saved.merchant.mapPin}
            onChange={mapPin => change({ ...shop, merchant: { ...shop.merchant, mapPin } })}/>
          <label className={styles.field}>门店简介（选填）<textarea maxLength={500} rows={2} value={shop.merchant.description} onChange={(e) => change({ ...shop, merchant: { ...shop.merchant, description: e.target.value } })} /></label>
        </section><aside className={layout.preview} aria-label="门店首页预览">
          <h2>顾客视图预览</h2>
          <article className={layout.previewCard}>
            <ShopCover shopId={shop.merchant.id} photos={shop.photos}
              alt={shop.merchant.name + "封面"} preview />
            <div><small>{shop.merchant.categoryLabel}</small><strong>{shop.merchant.name.trim() || "尚未填写店名"}</strong>
              {shop.merchant.address && <p>{shop.merchant.address}</p>}</div>
          </article>
          {previewButton}
          <p className={layout.previewNote}>{previewNote}</p>
        </aside></div>}
        {tab === "album" && <ShopPhotoEditor shopId={id} itemId={null} photos={shop.photos} hasPin={Boolean(shop.merchant.mapPin)}
          onChange={changePhotos} onUploadingChange={setUploading} />}
        {tab === "catalog" && <EvaluationEditor shop={shop} uploading={uploading} onChange={change} onPhotosChange={changePhotos} onUploadingChange={setUploading} />}
        {tab === "entries" && <EntryEditor shop={shop} saved={saved} onChange={change} />}
      </fieldset>
      {previewOpen && <StorefrontPreview shop={shop} statusNote={previewNote} onClose={() => setPreviewOpen(false)} />}
      <div className={styles.saveBar}>
        {error && <div role="alert" className={styles.error}>{error}{error.includes("重新载入") && <button type="button" className={styles.textAction} onClick={() => {
          if (window.confirm("重新载入最新版本后可核对当前草稿，继续？")) setRequest((n) => n + 1);
        }}>重新载入门店</button>}</div>}
        {notice && <p role="status" className={styles.notice}><Check size={16} />{notice}</p>}
        <div className={layout.saveLine}>
          <span className={layout.saveStatus} data-dirty={dirty || undefined} role="status">{uploading ? "正在上传照片…" : dirty ? "有未保存的修改" : "当前配置已保存"}</span>
          <div className={styles.actions}>
          <button className={saved.status === "active" ? "b-button-primary" : "b-button-secondary"} type="button" disabled={busy || uploading || !dirty} onClick={() => save(shop.status)}>{busy ? "正在保存…" : saved.status === "draft" ? "保存草稿" : "保存修改"}</button>
          {saved.status !== "active" ? <button className="b-button-primary" type="button" disabled={busy || uploading} onClick={() => save("active")}>{saved.status === "draft" ? "发布门店" : "恢复门店"}</button>
            : <button className={styles.subtleDanger} type="button" disabled={busy || uploading} onClick={() => save("paused")}>{dirty ? "保存并暂停门店" : "暂停门店"}</button>}
          {dirty && <button className={styles.textAction} disabled={busy || uploading} type="button" onClick={() => { setShop(saved); setError(""); setNotice("未保存的修改已取消。"); }}>取消修改</button>}
          </div>
        </div>
      </div>
    </>}
  </div>;
}
