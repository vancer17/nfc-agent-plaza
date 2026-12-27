/** 单店管理工作台。保存整份配置后，顾客端才读取已生效的资料。 */
"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Eye } from "lucide-react";
import { isShopAppOpen, type ShopConfig } from "@/domain/shops";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { EntryEditor } from "./entry-editor";
import { WorkspaceExperienceLink } from "./storefront-links";
import { EvaluationEditor } from "./evaluation-editor";
import { ShopPhotoEditor } from "./photo-editor";
import { StoreMapField } from "./store-map-field";
import { clearDraft, keepDraft, readDraft, type StoreDraft } from "./store-draft";
import { StoreDraftRecovery } from "./store-draft-recovery";
import { StorefrontPreview, storefrontStatusNote } from "./storefront-preview";
import { directoryQuery, getDirectoryFilters } from "./store-filters";
import { CATEGORY_LABELS, errorText, SHOP_ENDPOINT, shopRequest, STATUS_LABELS, writeShop } from "./shop-admin";
import styles from "./stores.module.css";
import layout from "./directory-editor.module.css";

type Section = "info" | "catalog" | "album" | "entries";

/** 保存前定位常见缺项，便于经营者在对应分区完成输入。 */
function incomplete(shop: ShopConfig): { section: Section; message: string } | null {
  if (!shop.merchant.name.trim()) return { section: "info", message: "请填写门店名称。" };
  if (shop.items.some((item) => !item.name.trim())) return { section: "catalog", message: "有评价项目尚未填写名称，请在项目列表中选择并补全。" };
  if (shop.facts.some((fact) => !fact.label.trim())) return { section: "catalog", message: "请补全评价项中顾客可勾选的描述。" };
  if (shop.cards.some((card) => !card.pointLabel.trim())) return { section: "entries", message: "请给每个顾客入口填写点位名称。" };
  if (shop.merchant.reviewTargets.some((target) => !target.displayName.trim())) return { section: "entries", message: "请给自定义评价平台填写平台名称。" };
  if (shop.merchant.reviewTargets.some((target) => !URL.canParse(target.webUrl) || new URL(target.webUrl).protocol !== "https:")) return { section: "entries", message: "请输入以 https:// 开头的有效平台地址，或清空未使用的平台。" };
  if (isShopAppOpen(shop, "a1") && !shop.facts.some((fact) => fact.enabled)) return { section: "catalog", message: "请至少启用一个通用或项目专属评价项后再开通到店评价。" };
  return null;
}

/** 先核验门店，再提供当前标签页的草稿。未上传完成的原始文件不写入存储。 */
export function StoreEditor({ id, draftKey }: { id: string; draftKey: string }) {
  const [saved, setSaved] = useState<ShopConfig | null>(null);
  const [shop, setShop] = useState<ShopConfig | null>(null);
  const [recovery, setRecovery] = useState<StoreDraft | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [request, setRequest] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [directoryHref, setDirectoryHref] = useState("/merchant/stores");
  const saving = useRef(false);
  const infoSection = useRef<HTMLElement>(null);
  const catalogSection = useRef<HTMLDivElement>(null);
  const albumSection = useRef<HTMLDivElement>(null);
  const entriesSection = useRef<HTMLDivElement>(null);
  const dirty = !!shop && shop !== saved;

  /** 平铺布局下定位到需要处理的区域，并把键盘焦点带到该区域首个控件。 */
  function goToSection(section: Section, focus = true) {
    const target = { info: infoSection.current, catalog: catalogSection.current, album: albumSection.current, entries: entriesSection.current }[section];
    window.requestAnimationFrame(() => {
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
      if (focus) target?.querySelector<HTMLElement>("input, textarea, select, button")?.focus({ preventScroll: true });
    });
  }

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
    if (invalid) { setError(invalid.message); setNotice(""); goToSection(invalid.section); return; }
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
        setNotice("门店已发布，可以分享顾客入口。");
        goToSection("entries", false);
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
      <header className={layout.detailHeader}>
        <div className={layout.detailLine}>
          <div>
            <div className={styles.titleRow}><h1>{saved.merchant.name}</h1><span className={styles.status} data-state={saved.status}>{STATUS_LABELS[saved.status]}</span></div>
            <p>{CATEGORY_LABELS[saved.merchant.category]}<span aria-hidden="true"> · </span>{saved.cards.length} 个点位</p>
          </div>
          <div className={styles.actions}>
            {saved.status === "active" && <WorkspaceExperienceLink href={merchantExperienceHref(saved.merchant.id)} />}
            {previewButton}
          </div>
        </div>
        {previewNote && <p className={layout.detailNote}>{previewNote}</p>}
      </header>
      <fieldset className={layout.flatSections} disabled={busy}>
        <section ref={infoSection} id="store-info" aria-labelledby="store-info-title" className={styles.panel}>
          <h2 id="store-info-title">门店资料</h2>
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
        </section>
        <div ref={catalogSection} id="store-catalog" className={layout.sectionAnchor}>
          <EvaluationEditor shop={shop} uploading={uploading} onChange={change} onPhotosChange={changePhotos} onUploadingChange={setUploading} />
        </div>
        <div ref={albumSection} id="store-album" className={layout.sectionAnchor}>
          <ShopPhotoEditor shopId={id} itemId={null} photos={shop.photos} hasPin={Boolean(shop.merchant.mapPin)}
            onChange={changePhotos} onUploadingChange={setUploading} />
        </div>
        <div ref={entriesSection} id="store-entries" className={layout.sectionAnchor}>
          <h2 className={layout.groupTitle}>应用与入口</h2>
          <EntryEditor shop={shop} saved={saved} onChange={change} />
        </div>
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
