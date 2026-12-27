/** 单店管理工作台。分区编辑统一合入门店草稿，只有整店保存成功后才更新顾客可见版本。 */
"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { ChevronRight } from "lucide-react";
import { isShopAppOpen, memberPreferenceSchema, reviewTargetIssue, shopConfigSchema, type ShopConfig } from "@/domain/shops";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import { EntryEditor, type EntryEditorHandle } from "./entry-editor";
import { EvaluationEditor, labelIssue, StoreTagEditor } from "./evaluation-editor";
import { ShopPhotoEditor } from "./photo-editor";
import { StoreMapField } from "./store-map-field";
import { clearDraft, hasStoreChanges, keepDraft, readDraft, type StoreDraft } from "./store-draft";
import { StoreDraftRecovery } from "./store-draft-recovery";
import { StoreSectionNav } from "./storefront-nav";
import { StoreHeader, StoreSaveBar } from "./store-actions";
import { StorefrontPreview, storefrontStatusNote } from "./storefront-preview";
import { directoryQuery, getDirectoryFilters } from "./store-filters";
import { errorText, SHOP_ENDPOINT, shopRequest, writeShop } from "./shop-admin";
import styles from "./stores.module.css";
import layout from "./directory-editor.module.css";

/** 门店首次载入及经营页深链共用的分区标识。 */
const sections = [
  { id: "store-info", label: "门店资料" },
  { id: "store-catalog", label: "本店项目" },
  { id: "store-album", label: "门店相册" },
  { id: "store-entries", label: "应用与入口" },
];

/** 先核验门店，再允许恢复当前标签页的草稿。 */
export function StoreEditor({ id, draftKey }: { id: string; draftKey: string }): ReactElement {
  const [saved, setSaved] = useState<ShopConfig | null>(null);
  const [shop, setShop] = useState<ShopConfig | null>(null);
  const [recovery, setRecovery] = useState<StoreDraft | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [request, setRequest] = useState(0);
  const [resetKey, setResetKey] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [tagMessage, setTagMessage] = useState<string | null>(null);
  const [openItemId, setOpenItemId] = useState<string>();
  const [directoryHref, setDirectoryHref] = useState("/merchant/stores");
  const saving = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const entries = useRef<EntryEditorHandle>(null);
  const ready = !!shop && !!saved && !recovery;
  const dirty = !!shop && !!saved && hasStoreChanges(shop, saved);

  useEffect(/** 切店或冲突重载时取消旧请求。 */ () => {
    const controller = new AbortController();
    shopRequest<{ shop: ShopConfig }>(SHOP_ENDPOINT + "/" + id, { signal: controller.signal })
      .then(/** 复核门店版本，保留清单返回时的筛选。 */ ({ shop }) => {
        if (controller.signal.aborted) return;
        setShop(shop);
        setSaved(shop);
        setRecovery(readDraft(draftKey, shop));
        setError("");
        setDirectoryHref("/merchant/stores" + directoryQuery(getDirectoryFilters(window.location.search)));
      })
      .catch(/** 网络失败时允许重试。 */ (cause: unknown) => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return /** 不让迟到的响应覆盖新配置。 */ () => controller.abort();
  }, [id, request, draftKey]);

  useEffect(/** 清单或数据触点带锚点进入时，等待控件挂载后定位。 */ () => {
    if (!ready) return;
    const target = window.location.hash.slice(1);
    if (sections.some(/** 仅定位到本页的已知锚点。 */ section => section.id === target)) {
      document.getElementById(target)?.scrollIntoView({ block: "start" });
    }
  }, [ready]);

  useEffect(/** 后退、前进或刷新后，可在当前标签页重新打开整店草稿。 */ () => {
    if (!shop || recovery) return;
    if (dirty || uploading) keepDraft(draftKey, { shop, uploading });
    else clearDraft(draftKey);
  }, [draftKey, shop, dirty, uploading, recovery]);

  useEffect(/** 短暂反馈成功结果，不长期占用表单空间。 */ () => {
    if (!notice || dirty || !saved || saved.status !== "active") return;
    const timeout = window.setTimeout(/** 成功消息到期。 */ () => setNotice(""), 3600);
    return /** 不清除后续操作产生的提示。 */ () => window.clearTimeout(timeout);
  }, [notice, saved, dirty]);

  const discard = useCallback(/** 仅在确认舍弃后清理表单备份。 */ () => clearDraft(draftKey), [draftKey]);
  useUnsavedGuard(busy ? "正在保存门店配置，仍要离开吗？" : uploading ? "照片仍在上传，离开将丢失未保存的修改。继续离开？"
    : dirty ? "离开将舍弃未保存的修改。继续离开？" : "", busy ? undefined : discard);

  /** 仅替换照片分支，保留上传过程中填写的其他资料。 */
  const changePhotos = useCallback(/** 收到相册已应用的照片列表。 */ (photos: ShopConfig["photos"]): void => {
    setShop(/** 基于最新表单更新。 */ previous => previous ? { ...previous, photos } : previous);
    setNotice("");
    setError("");
  }, []);

  /** 收到用户更改即清除过时的结果消息。 */
  function change(next: ShopConfig): void {
    setShop(next);
    setNotice("");
    setError("");
  }

  /** 放弃未发布的所有分区修改，清理本地上传重试队列。 */
  function reset(): void {
    if (!saved) return;
    change(saved);
    setResetKey(resetKey + 1);
    setNotice("未保存的修改已取消。");
  }

  /** 旧草稿可能包含未填完的行。打开对应对象，避免用户在整页查找隐藏字段。 */
  function validate(next: ShopConfig): boolean {
    if (!next.merchant.name.trim()) {
      setError("请填写门店名称。");
      nameInput.current?.focus();
      return false;
    }
    for (const item of next.items) {
      if (!item.name.trim()) { setOpenItemId(item.id); return false; }
    }
    const tagIssue = labelIssue(next.facts);
    if (tagIssue) {
      if (tagIssue.itemId) setOpenItemId(tagIssue.itemId);
      else setTagMessage(tagIssue.message);
      return false;
    }
    for (const card of next.cards) {
      if (!card.pointLabel.trim()) { entries.current?.editPoint(card.pointId); return false; }
    }
    for (const target of next.merchant.reviewTargets) {
      if (reviewTargetIssue(target)) { entries.current?.editPlatforms(); return false; }
    }
    if (next.memberPreference && !memberPreferenceSchema.safeParse(next.memberPreference).success) {
      entries.current?.editPreference();
      return false;
    }
    if (isShopAppOpen(next, "a1") && !next.facts.some(/** 全店或项目专属标签均可。 */ fact => fact.enabled)) {
      setTagMessage("开放到店评价前，请启用至少一个全店标签或项目专属标签。");
      return false;
    }
    return true;
  }

  /** 对本次目标状态做校验，保存成功后用服务端分配的版本、照片与短码刷新所有入口。 */
  async function save(status: ShopConfig["status"]): Promise<void> {
    if (!shop || saving.current || uploading) return;
    const next = { ...shop, status };
    setError("");
    setNotice("");
    if (!validate(next)) return;
    saving.current = true;
    setBusy(true);
    try {
      const result = await writeShop(next);
      clearDraft(draftKey);
      setSaved(result);
      setShop(result);
      if (saved?.status !== "active" && status === "active") {
        setNotice(saved?.status === "paused" ? "门店已恢复。" : "门店已发布。");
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

  /** 冲突重载仍走原草稿核对流程，避免直接覆盖较新配置。 */
  function reload(): void {
    setRequest(request + 1);
  }

  /** 读取失败或等待恢复时不挂载编辑抽屉。 */
  function content(): ReactElement {
    if (!shop || !saved) return <section className={styles.panel}>
      <h1>门店配置</h1>{error ? <div role="alert" className={styles.error}>{error} <button type="button" className={styles.textAction} onClick={reload}>重新读取</button></div> : <p role="status">正在读取门店资料…</p>}
    </section>;
    if (recovery) return <StoreDraftRecovery draft={recovery} saved={saved}
      onRestore={/** 恢复同版本草稿，上传中断时提示重选。 */ () => {
        setShop(recovery.shop);
        setRecovery(null);
        setNotice(recovery.uploading ? "已恢复表单，请重新选择未上传完成的照片。" : "已恢复上次未保存的修改。");
      }}
      onDiscard={/** 明确舍弃旧版后清除备份。 */ () => { discard(); setRecovery(null); }} />;
    const merchant = shop.merchant;
    return <>
      <StoreHeader saved={saved} locked={busy || uploading} dirty={dirty}
        onPreview={/** 预览当前版本。 */ () => setPreviewOpen(true)}
        onPause={/** 暂停时一并提交已确认的修改。 */ () => void save("paused")} />
      <StoreSectionNav sections={sections} label="门店配置分区" className={layout.sectionNav} />
      <fieldset className={layout.flatSections} disabled={busy} key={resetKey}>
        <section id="store-info" aria-labelledby="store-info-title" className={styles.panel}>
          <h2 id="store-info-title">门店资料</h2>
          <div className={layout.infoGrid} data-pin={!!merchant.mapPin || undefined}>
            <div className={layout.profile}>
              <div className={styles.grid}>
                <label className={styles.field}>门店名称<input ref={nameInput} maxLength={80} value={merchant.name}
                  onChange={/** 仅变更门店展示名。 */ e => change({ ...shop, merchant: { ...merchant, name: e.target.value } })} /></label>
                <label className={styles.field}>营业时间（选填）<input maxLength={100} value={merchant.businessHours}
                  onChange={/** 保留原有自由文本营业时间。 */ e => change({ ...shop, merchant: { ...merchant, businessHours: e.target.value } })} /></label>
              </div>
              <label className={styles.field}>地址（选填）<input maxLength={200} value={merchant.address}
                onChange={/** 文字地址不自动移动标记。 */ e => change({ ...shop, merchant: { ...merchant, address: e.target.value } })} /></label>
              <label className={styles.field}>门店简介（选填）<textarea maxLength={shopConfigSchema.shape.merchant.shape.description.maxLength ?? undefined} rows={2} value={merchant.description}
                onChange={/** 编辑顾客主页文案。 */ e => change({ ...shop, merchant: { ...merchant, description: e.target.value } })} /></label>
            </div>
            <StoreMapField merchant={merchant} savedAddress={saved.merchant.address} savedPin={saved.merchant.mapPin}
              onChange={/** 选点与其余资料一起保存。 */ mapPin => change({ ...shop, merchant: { ...merchant, mapPin } })} />
          </div>
        </section>
        <div id="store-catalog" className={layout.sectionAnchor}>
          <EvaluationEditor shop={shop} uploading={uploading} onChange={change} onUploadingChange={setUploading}
            openItemId={openItemId} onItemClose={/** 允许再次定位同一个未完成项目。 */ () => setOpenItemId(undefined)} />
        </div>
        <div id="store-album" className={layout.sectionAnchor}>
          <ShopPhotoEditor shopId={id} itemId={null} photos={shop.photos} hasPin={Boolean(merchant.mapPin)}
            onChange={changePhotos} onUploadingChange={setUploading} />
        </div>
        <div id="store-entries" className={layout.sectionAnchor}>
          <EntryEditor ref={entries} shop={shop} saved={saved} onChange={change} uploading={uploading} onUploadingChange={setUploading}
            onEditTags={/** 编辑跨项目评价标签。 */ () => setTagMessage("")} />
        </div>
      </fieldset>
      {tagMessage !== null && <StoreTagEditor shop={shop} initialError={tagMessage} onChange={change}
        onDismiss={/** 关闭标签编辑。 */ () => setTagMessage(null)} />}
      {previewOpen && <StorefrontPreview shop={shop} statusNote={storefrontStatusNote(saved, dirty)}
        onClose={/** 关闭只读预览。 */ () => setPreviewOpen(false)} />}
      <StoreSaveBar saved={saved} busy={busy} uploading={uploading} dirty={dirty} error={error}
        notice={notice} onReload={reload} onReset={reset} onSave={save} />
    </>;
  }

  return <div className={"b-workspace-page " + layout.editor}>
    <nav aria-label="当前位置" className={layout.breadcrumb}><span>经营管理</span><ChevronRight size={13} aria-hidden="true" />
      <Link href={directoryHref}>门店管理</Link>{saved && <><ChevronRight size={13} aria-hidden="true" /><span aria-current="page">{saved.merchant.name}</span></>}
    </nav>
    {content()}
  </div>;
}
