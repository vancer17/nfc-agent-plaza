/** 经营者的门店清单、筛选和草稿登记。 */
"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type JSX, type KeyboardEvent } from "react";
import { ChevronRight, ImagePlus, Plus, Search, Store, X } from "lucide-react";
import type { CoverView, ShopConfig } from "@/domain/shops";
import type { MerchantCategory } from "@/domain/a1/schema";
import { useStoreLink } from "@/components/federation/store-link";
import { uploadShopPhoto } from "./photo-editor";
import { CoverEditor } from "./cover-editor";
import { CoverFrame } from "./cover-frame";
import { selectShopCover } from "./store-gallery";
import { APPLICATIONS, CATEGORY_LABELS, errorText, SHOP_ENDPOINT, shopRequest, STATUS_LABELS, writeShop } from "./shop-admin";
import { directoryQuery, getDirectoryFilters, type DirectoryFilters } from "./store-filters";
import styles from "./stores.module.css";
import layout from "./directory-editor.module.css";

/** 权限由工作台账号决定。互联目录只接受显式的正式管理员授权。 */
interface StoreDirectoryProps {
  canCreate?: boolean;
  canFederate?: boolean;
  initialFederation?: boolean;
}

/** 读取真实门店，区分初次登记、筛选无结果和读取失败。 */
export function StoreDirectory({ canCreate = true, canFederate = false, initialFederation = false }: StoreDirectoryProps): JSX.Element {
  const router = useRouter();
  const [shops, setShops] = useState<ShopConfig[] | null>(null);
  const [loadingAttempt, setLoadingAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [filters, setFilters] = useState<DirectoryFilters>({ name: "", status: "" });
  const [name, setName] = useState("");
  const [category, setCategory] = useState<MerchantCategory>("restaurant");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState("");
  const [coverView, setCoverView] = useState<CoverView>();
  const [created, setCreated] = useState<ShopConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const federation = useStoreLink(canFederate, initialFederation);
  const shareOrigin = useRef<string | null>(null);
  const sharing = federation.active || !!federation.overlay;
  const submitting = useRef(false);

  useEffect(/** 预检关闭或返回清单后，按门店 ID 找回已重新渲染的按钮。 */ (): void => {
    if (sharing || !shareOrigin.current) return;
    document.getElementById(shareOrigin.current)?.focus();
    shareOrigin.current = null;
  }, [sharing]);

  useEffect(() => {
    const controller = new AbortController();
    function restoreFilters() { setFilters(getDirectoryFilters(window.location.search)); }
    shopRequest<{ shops: ShopConfig[] }>(SHOP_ENDPOINT, { signal: controller.signal })
      .then((data) => { restoreFilters(); setShops(data.shops); setLoadError(""); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setLoadError(errorText(cause)); });
    window.addEventListener("popstate", restoreFilters);
    return () => { controller.abort(); window.removeEventListener("popstate", restoreFilters); };
  }, [loadingAttempt]);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  function filter(next: DirectoryFilters) {
    setFilters(next);
    window.history.replaceState(null, "", "/merchant/stores" + directoryQuery(next));
  }

  function selectCover(selected: File | null) {
    setFile(selected);
    setCoverView(undefined);
    setPreview(selected ? URL.createObjectURL(selected) : "");
  }

  /** 已登记的门店沿用原 ID，重试时在最新配置上保存封面。 */
  async function register(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || !name.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const shop = created
        ? (await shopRequest<{ shop: ShopConfig }>(SHOP_ENDPOINT + "/" + created.merchant.id)).shop
        : (await shopRequest<{ shop: ShopConfig }>(SHOP_ENDPOINT, {
          method: "POST", body: JSON.stringify({ name: name.trim(), category }),
        })).shop;
      setCreated(shop);
      if (file) {
        const photo = await uploadShopPhoto(shop.merchant.id, file);
        await writeShop({ ...shop, photos: [...shop.photos.map((current) => ({ ...current, cover: false })), {
          ...photo, cover: true, visible: true, category: "exterior", coverView,
        }] });
      }
      dialog.current?.close();
      router.push("/merchant/stores/" + shop.merchant.id + directoryQuery(filters));
    } catch (cause) {
      setError(errorText(cause));
      submitting.current = false;
      setBusy(false);
    }
  }

  function resetRegistration() {
    submitting.current = false;
    setBusy(false);
    setName("");
    setCategory("restaurant");
    selectCover(null);
    setCreated(null);
    setError("");
    if (created) setLoadingAttempt((value) => value + 1);
  }

  /** 两个目录的键盘焦点和当前选中项保持一致。 */
  function navigateTabs(event: KeyboardEvent<HTMLDivElement>): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    shareOrigin.current = null;
    const remote = event.key === "End" || (event.key !== "Home" && !federation.active);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[remote ? 1 : 0]?.focus();
    federation.select(remote);
  }

  const keyword = filters.name.trim().toLocaleLowerCase();
  const matches = (shops ?? []).filter((shop) => (!filters.status || shop.status === filters.status)
    && shop.merchant.name.toLocaleLowerCase().includes(keyword));
  const registerButton = canCreate && !federation.active && <button className="b-button-primary" type="button"
    onClick={/** 本地登记始终独立于客流共享。 */ (): void => dialog.current?.showModal()}>
    <Plus aria-hidden="true" size={17} />添加门店
  </button>;

  return <div className="b-workspace-page">
    <header className="b-page-header"><div>
      <p className={layout.breadcrumb}>经营管理<ChevronRight size={13} aria-hidden="true" />门店管理</p>
      <h1 className={styles.pageTitle}>门店管理</h1>
    </div>
      <div className={layout.storeActions}>
        {registerButton}
      </div>
    </header>
    {canFederate && <div className={layout.tabs} role="tablist" aria-label="门店管理" onKeyDown={navigateTabs}>
      <button type="button" role="tab" id="store-list-tab" aria-controls="store-panel"
        tabIndex={federation.active ? -1 : 0} aria-selected={!federation.active}
        onClick={/** 返回上次筛选的本地门店。 */ (): void => federation.select(false)}>门店清单</button>
      <button type="button" role="tab" id="store-sharing-tab" aria-controls="store-panel"
        tabIndex={federation.active ? 0 : -1} aria-selected={federation.active}
        onClick={/** 管理员在未启用时也能查看互联设置。 */ (): void => federation.select(true)}>客流共享</button>
    </div>}
    <div id="store-panel" role={canFederate ? "tabpanel" : undefined}
      aria-labelledby={canFederate ? federation.active ? "store-sharing-tab" : "store-list-tab" : undefined}>
    {federation.panel ?? (loadError ? <div role="alert" className={styles.error}>{loadError} <button className={styles.textAction} onClick={() => setLoadingAttempt((n) => n + 1)}>重新读取</button></div>
      : !shops ? <p role="status">正在读取门店…</p>
      : shops.length === 0 ? <section className={styles.empty}>
        <span className={layout.emptyIcon}><Store aria-hidden="true" size={27} /></span>
        <h2>{canCreate ? "尚未登记门店" : "暂无可管理的门店"}</h2>
        <p>{canFederate ? "可添加本地门店，也可直接在「客流共享」接收邀请，无需先登记门店。" : canCreate ? "注册后，可为门店配置评价对象、照片和顾客入口。" : "请联系管理员分配门店。"}</p>
        {canFederate && <button type="button" className={styles.textAction}
          onClick={/** 总部可以没有本地摄像头和门店。 */ (): void => federation.select(true)}>前往客流共享<ChevronRight size={14} /></button>}
      </section>
      : <section className={layout.directory} aria-labelledby="shop-directory-title">
        <h2 id="shop-directory-title">{canFederate ? "本地门店" : "门店清单"} <span>{shops.length}</span></h2>
        <div className={layout.filters}>
          <label className={layout.search}><Search size={16} aria-hidden="true" /><input type="search" aria-label="搜索门店名称" placeholder="搜索门店名称"
            maxLength={80} value={filters.name} onChange={(event) => filter({ ...filters, name: event.target.value })} /></label>
          <select aria-label="筛选发布状态" className={layout.statusFilter} value={filters.status}
            onChange={(event) => filter({ ...filters, status: event.target.value as DirectoryFilters["status"] })}>
            <option value="">全部发布状态</option>{Object.entries(STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
        {matches.length ? <table className={layout.table} aria-label="门店清单"><thead><tr>
          <th scope="col">门店</th><th scope="col">发布状态</th><th scope="col">已选应用</th><th scope="col">点位数</th><th scope="col">操作</th>
        </tr></thead><tbody>{matches.map((shop) => {
          const cover = selectShopCover(shop.photos);
          return <tr key={shop.merchant.id}>
            <th scope="row"><div className={layout.storeName}><span className={cover ? layout.listCover : styles.shopIcon}>{cover ? <CoverFrame alt=""
              view={cover.coverView} loading="lazy" src={SHOP_ENDPOINT + "/" + shop.merchant.id + "/photos/" + cover.id + "?size=thumb"} /> : <Store size={20} aria-hidden="true" />}</span>
              <span><strong>{shop.merchant.name}</strong><small>{CATEGORY_LABELS[shop.merchant.category]}</small></span></div></th>
            <td><span className={styles.status} data-state={shop.status}>{STATUS_LABELS[shop.status]}</span></td>
            <td data-label="已选应用">{APPLICATIONS.filter((app) => shop.enabledApps.includes(app.id)).map((app) => app.name).join("、") || "未选择"}</td>
            <td data-label="点位数">{shop.cards.length}</td>
            <td><div className={layout.rowActions}>
              {federation.enabled && <button type="button" id={"share-" + shop.merchant.id} className={styles.textAction}
                onClick={/** 按该行真实门店 ID 核对来源。 */ (event): void => {
                  shareOrigin.current = event.currentTarget.id;
                  void federation.share(shop.merchant.id);
                }}>共享客流</button>}
              <Link className={styles.textAction} aria-label={"管理" + shop.merchant.name}
              href={"/merchant/stores/" + shop.merchant.id + directoryQuery(filters)}>管理<ChevronRight size={14} aria-hidden="true" /></Link></div></td>
          </tr>;
        })}</tbody></table> : <div className={layout.noMatches}><p>没有符合条件的门店</p>
          <button type="button" className={styles.textAction} onClick={() => filter({ name: "", status: "" })}>清除筛选</button></div>}
      </section>)}
    </div>
    {federation.overlay}
    {canCreate && <dialog ref={dialog} className={layout.registerDialog} aria-labelledby="register-shop-title"
      onClose={event => { if (event.target === event.currentTarget) resetRegistration(); }}
      onCancel={(event) => { if (submitting.current) event.preventDefault(); }}>
      <form onSubmit={register}>
        <div className={layout.dialogHead}><h2 id="register-shop-title">注册本地门店</h2>
          <button type="button" disabled={busy} aria-label="关闭注册面板" onClick={() => dialog.current?.close()}><X size={19} /></button></div>
        <fieldset disabled={busy} className={layout.dialogFields}>
          <label className={styles.field}>门店名称<input autoFocus readOnly={!!created} required maxLength={80} placeholder="填写顾客熟悉的店名" value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className={styles.field}>所属行业<select disabled={!!created} value={category} onChange={(e) => setCategory(e.target.value as MerchantCategory)}>
            {Object.entries(CATEGORY_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <label className={styles.field}>门店封面（选填）<span className={styles.coverUpload}>
            {file && preview ? <span className={layout.uploadCover}><CoverFrame src={preview} alt="待上传的门店封面" view={coverView} /></span> : <ImagePlus size={24} />}
            <span className={layout.fileName}>{file?.name ?? "选择门头或外观照片"}</span>
            <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => { selectCover(e.target.files?.[0] ?? null); e.target.value = ""; }} />
          </span></label>
          {file && <div className={styles.actions}>
            <CoverEditor src={preview} view={coverView} photoCount={1} onApply={setCoverView} />
            <button className={styles.textAction} type="button" onClick={() => selectCover(null)}>移除待上传封面</button>
            <small>门店发布后顾客可查看这张封面和完整照片。</small>
          </div>}
          {error && <div role="alert" className={styles.error}>{created && "门店已登记，封面尚未保存。"}{error}</div>}
          {created && !busy && <Link className={styles.textAction} href={"/merchant/stores/" + created.merchant.id + directoryQuery(filters)}>前往已登记门店</Link>}
        </fieldset>
        <div className={layout.dialogFoot}>
          <button className="b-button-secondary" disabled={busy} type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button className="b-button-primary" disabled={busy} type="submit">{busy ? "正在保存…" : created ? "重试并继续" : "登记并配置"}</button>
        </div>
      </form>
    </dialog>}
  </div>;
}
