/**
 * 门店管理的应用开关、应用设置和实体点位。
 * 表单仅更新整店草稿，分享入口严格读取服务端已保存的版本和卡号。
 */
"use client";

import { useEffect, useImperativeHandle, useRef, useState, type ReactElement, type Ref } from "react";
import Link from "next/link";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { Clapperboard, CreditCard, Headset, MapPin, MessageSquareText, Plus, Undo2 } from "lucide-react";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { DEFAULT_MEMBER_PREFERENCE } from "@/domain/a3/member";
import {
  isShopAppOpen, normalizedPointType, POINT_TYPE_OPTIONS, pointTypeLabel, SHOP_ENTRY_LIMITS, shopConfigSchema,
  type ShopApp, type ShopConfig,
} from "@/domain/shops";
import { createAnonymousId } from "@/lib/anonymous-id";
import { A2Materials } from "./a2-materials";
import { PlatformDrawer, PreferenceDrawer } from "./entry-settings";
import { APPLICATIONS } from "./shop-admin";
import { StoreShareButton } from "./storefront-links";
import styles from "./stores.module.css";
import layout from "./entry-editor.module.css";

/** 整店保存发现未完成的旧草稿时，打开并定位到具体问题。 */
export interface EntryEditorHandle {
  /** 按稳定点位标识打开名称输入。 */
  editPoint(pointId: string): void;
  /** 打开评价平台并标记错误地址。 */
  editPlatforms(): void;
  /** 打开偏好题并标记错误选项。 */
  editPreference(): void;
}

/** 编辑使用当前草稿，已保存版本提供状态、分享和撤销点位移除所需的数据。 */
interface EntryProps {
  shop: ShopConfig;
  saved: ShopConfig;
  onChange: (next: ShopConfig) => void;
  onEditTags: () => void;
  uploading?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
  ref?: Ref<EntryEditorHandle>;
}

/** 当前实体点位以服务端分配的卡号区分已保存和新增。 */
type Point = ShopConfig["cards"][number];

/** 只允许同时打开一项配置，选择新增点位时没有初始点位。 */
type Editing = { kind: "point"; point?: Point } | { kind: "platforms" | "preference"; validate: boolean } | { kind: "materials" };

/** 点位抽屉只修改可编辑字段，已发布卡号和标识始终由父组件保留。 */
interface PointProps {
  initial?: Point;
  onDismiss: () => void;
  onApply: (label: string, type: Point["pointType"]) => void;
  onRemove?: () => void;
}

/** 保存前只在抽屉内编辑，移除已保存点位前说明对旧入口的影响。 */
function PointDrawer({ initial, onDismiss, onApply, onRemove }: PointProps): ReactElement {
  const [name, setName] = useState(initial?.pointLabel ?? "");
  const [type, setType] = useState<Point["pointType"]>(initial?.pointType ?? "entrance");
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState(initial && !name.trim() ? "请填写点位名称。" : "");
  const field = useRef<HTMLInputElement>(null);
  const dirty = name !== (initial?.pointLabel ?? "") || type !== (initial?.pointType ?? "entrance");
  useEffect(/** 新增时可直接输入，也方便定位旧草稿的空点位。 */ () => field.current?.focus(), []);

  /** 只提交完成的点位，取消新建不会产生空行。 */
  function apply(): void {
    if (!name.trim()) {
      setError("请填写点位名称。");
      field.current?.focus();
      return;
    }
    if (!dirty) return onDismiss();
    onApply(name.trim(), type);
  }

  return <EditorDrawer title={initial ? "编辑点位" : "添加点位"} onDismiss={onDismiss} dirty={dirty} error={error}
    onApply={apply} footer={onRemove && <button className={styles.subtleDanger} type="button"
      onClick={/** 显示此次移除的具体后果。 */ () => setConfirming(true)}>移除点位</button>}>
    <label className={styles.field}>点位名称
      <input ref={field} maxLength={shopConfigSchema.shape.cards.element.shape.pointLabel.maxLength ?? undefined}
        aria-invalid={!!error} value={name} placeholder="例如靠窗区"
        onChange={/** 输入后清除名称提示。 */ event => { setName(event.target.value); setError(""); }} />
    </label>
    <label className={styles.field}>点位类型
      <select value={normalizedPointType(type)} onChange={/** 只接收可配置的实体类型。 */ event => {
        const option = POINT_TYPE_OPTIONS.find(/** 从选项还原领域类型。 */ entry => entry.value === event.target.value);
        if (option) setType(option.value);
      }}>
        {POINT_TYPE_OPTIONS.map(/** 保持与其他点位入口相同的分类。 */ option =>
          <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
    {confirming && initial && onRemove && <ConfirmDialog title="移除点位？" confirmLabel="确认移除" onConfirm={onRemove}
      onCancel={/** 返回本次点位编辑。 */ () => setConfirming(false)}>
      {initial.cardId ? <>保存门店后，「{initial.pointLabel}」原有的 NFC 卡、二维码和链接将失效。保存前可以撤销。</>
        : <>将从草稿中移除「{initial.pointLabel}」。</>}
    </ConfirmDialog>}
  </EditorDrawer>;
}

/** 展示将要发生的变更或线上生效状态，暂停与草稿门店不会显示为已开放。 */
function appState(saved: ShopConfig, app: ShopApp, checked: boolean): string {
  if (saved.enabledApps.includes(app) !== checked) return checked ? "待开启" : "待关闭";
  if (isShopAppOpen(saved, app)) return "已开放";
  if (!checked) return "未启用";
  return saved.status === "draft" ? "待发布" : "已暂停";
}

/** 点位行的草稿、正式版本及待移除状态。 */
interface PointRow { point: Point; original?: Point; removed: boolean }

/** 按已保存顺序展示点位和待移除行，新点位依照草稿顺序追加。 */
function pointRows(saved: Point[], draft: Point[]): PointRow[] {
  const current = new Map(draft.map(/** 以稳定标识关联保存前后的点位。 */ point => [point.pointId, point]));
  const rows: PointRow[] = [];
  for (const original of saved) {
    const point = current.get(original.pointId);
    rows.push({ point: point ?? original, original, removed: !point });
    current.delete(original.pointId);
  }
  for (const point of current.values()) rows.push({ point, removed: false });
  return rows;
}

/** 同一行呈现应用开关、状态与相关配置，点位和门店主页沿用独立的分享来源。 */
export function EntryEditor({ shop, saved, onChange, onEditTags, uploading, onUploadingChange, ref }: EntryProps): ReactElement {
  const [editing, setEditing] = useState<Editing | null>(null);
  const addPoint = useRef<HTMLButtonElement>(null);
  const rows = pointRows(saved.cards, shop.cards);
  const full = shop.cards.length >= SHOP_ENTRY_LIMITS.maxPoints;
  const platformsChanged = JSON.stringify(shop.merchant.reviewTargets) !== JSON.stringify(saved.merchant.reviewTargets);

  useImperativeHandle(ref, /** 仅向保存校验公开具体的纠错入口。 */ () => ({
    /** 查找需要补全名称的点位并进入编辑。 */
    editPoint(pointId: string): void {
      const point = shop.cards.find(/** 对应当前版本的点位。 */ entry => entry.pointId === pointId);
      if (point) setEditing({ kind: "point", point });
    },
    /** 复用平台编辑器的字段校验。 */
    editPlatforms(): void { setEditing({ kind: "platforms", validate: true }); },
    /** 复用偏好题编辑器的字段校验。 */
    editPreference(): void { setEditing({ kind: "preference", validate: true }); },
  }), [shop.cards]);

  /** 切换应用不会丢弃已配置的内容，恢复原开关组合时保留原应用顺序。 */
  function selectApp(id: ShopApp, enabled: boolean): void {
    const next = new Set(shop.enabledApps);
    if (enabled) next.add(id);
    else next.delete(id);
    const order = new Set([...saved.enabledApps, ...next]);
    onChange({ ...shop, enabledApps: [...order].filter(/** 仅保留勾选的应用。 */ app => next.has(app)) });
  }

  /** 放弃抽屉的局部草稿。 */
  function dismiss(): void { setEditing(null); }

  /** 在校验通过后一次性将局部字段写入当前整店草稿。 */
  function apply(patch: Partial<Pick<ShopConfig, "cards" | "merchant" | "memberPreference" | "photos">>): void {
    onChange({ ...shop, ...patch });
    dismiss();
  }

  /** 新点位只生成稳定 ID，卡号留给服务端正式保存时分配。 */
  function applyPoint(pointLabel: string, pointType: Point["pointType"]): void {
    if (editing?.kind !== "point") return;
    const current = editing.point;
    const cards = current ? shop.cards.map(/** 更新指定点位并保留原卡号。 */ point =>
      point.pointId === current.pointId ? { ...point, pointLabel, pointType } : point)
      : [...shop.cards, { merchantId: shop.merchant.id, pointId: createAnonymousId(), cardId: "", pointLabel, pointType }];
    apply({ cards });
  }

  /** 已保存的点位留在列表显示待移除，最后一个实体点位不可移除。 */
  function removePoint(): void {
    if (editing?.kind !== "point" || !editing.point || shop.cards.length <= 1) return;
    const id = editing.point.pointId;
    apply({ cards: shop.cards.filter(/** 只修改当前门店草稿。 */ point => point.pointId !== id) });
    window.requestAnimationFrame(/** 原编辑按钮已移除，优先返回同一行的撤销操作。 */ () => {
      (document.getElementById("restore-point-" + id) ?? addPoint.current)?.focus();
    });
  }

  /** 按原相对顺序撤销单个移除，不覆盖其他点位的编辑。 */
  function restorePoint(id: string): void {
    const cards = rows.flatMap(/** 保留未移除和刚恢复的行。 */ row => !row.removed || row.point.pointId === id ? [row.point] : []);
    onChange({ ...shop, cards });
  }

  return <div className={styles.stack}>
    <section className={layout.panel} aria-label="应用设置">
      <h2>应用设置</h2>
      {APPLICATIONS.map(/** 各应用配置独立于开放状态，支持先配置再开通。 */ app => {
        const checked = shop.enabledApps.includes(app.id);
        const state = appState(saved, app.id, checked);
        const Icon = app.id === "a1" ? MessageSquareText : app.id === "a2" ? Clapperboard : app.id === "a5" ? Headset : CreditCard;
        return <div className={layout.row} key={app.id}>
          <div className={layout.identity}>
            <span className={layout.glyph}><Icon size={17} aria-hidden="true" /></span>
            {app.id === "a5" ? <strong>{app.name}</strong> : <label className={layout.toggle}>
              <input type="checkbox" checked={checked} aria-label={app.name}
                onChange={/** 更新当前草稿开关。 */ event => selectApp(app.id, event.target.checked)} />{app.name}
            </label>}
            <small className={layout.state} data-state={state}>{state}</small>
          </div>
          <div className={layout.actions}>
            {app.id === "a1" && <>
              <button type="button" className={styles.textAction} aria-haspopup="dialog" onClick={onEditTags}>全店标签</button>
              <button type="button" className={styles.textAction} aria-haspopup="dialog"
                onClick={/** 进入第三方评价设置。 */ () => setEditing({ kind: "platforms", validate: false })}>评价平台</button>
            </>}
            {app.id === "a2" && <button type="button" className={styles.textAction} aria-haspopup="dialog" disabled={uploading}
              onClick={/** 编辑授权时沿用整店草稿里的项目和门店相册。 */ (): void => setEditing({ kind: "materials" })}>出片素材</button>}
            {app.id === "a5" && <Link className={styles.textAction} href={workspaceAppHref("a5", saved.merchant.id)}>
              {checked ? "管理接待" : "配置并开通"}
            </Link>}
            {app.id === "a3" && <button type="button" className={styles.textAction} aria-haspopup="dialog"
              onClick={/** 进入入会偏好设置。 */ () => setEditing({ kind: "preference", validate: false })}>偏好问题</button>}
          </div>
          {app.id === "a1" && platformsChanged &&
            <p role="status" className={layout.platformNotice}>评价平台已更新，保存门店后生效。</p>}
        </div>;
      })}
    </section>
    <section className={layout.panel} aria-label="实体点位">
      <div className={layout.heading}>
        <h2>实体点位 <small className={layout.note}>{shop.cards.length} 个</small></h2>
        <button ref={addPoint} type="button" className="b-button-secondary" aria-haspopup="dialog" disabled={full}
          onClick={/** 先打开空表单，不提前增加点位。 */ () => setEditing({ kind: "point" })}>
          <Plus size={16} aria-hidden="true" />添加点位
        </button>
      </div>
      {full && <p className={layout.note}>最多可配置 {SHOP_ENTRY_LIMITS.maxPoints} 个实体点位。</p>}
      {rows.map(/** 分享始终使用已保存点位的名称、类型和卡号。 */ ({ point, original, removed }) => {
        const type = pointTypeLabel(point.pointType);
        const name = point.pointLabel.trim() || "未命名点位";
        const pending = !original || original.pointLabel !== point.pointLabel || original.pointType !== point.pointType;
        return <div key={point.pointId} className={layout.row} role="group" aria-label={"点位入口 · " + name}>
          <div className={layout.identity}>
            <span className={layout.glyph}><MapPin size={17} aria-hidden="true" /></span>
            <strong>{name}</strong>{type !== name && <small className={layout.note}>{type}</small>}
            {(removed || pending) && <small className={layout.state} data-state="待保存">
              {removed ? "待移除" : "待保存"}
            </small>}
          </div>
          <div className={layout.actions}>
            {removed ? <button id={"restore-point-" + point.pointId} className={styles.textAction} type="button" disabled={full}
              onClick={/** 恢复原有点位及卡号。 */ () => restorePoint(point.pointId)}>
              <Undo2 size={15} aria-hidden="true" />撤销移除
            </button> : <>
              <button type="button" className={styles.textAction} aria-haspopup="dialog" aria-label={"编辑点位 · " + name}
                onClick={/** 进入当前点位详情。 */ () => setEditing({ kind: "point", point })}>编辑</button>
              {original && <StoreShareButton saved={saved} card={original} />}
            </>}
          </div>
        </div>;
      })}
    </section>
    {editing?.kind === "point" && <PointDrawer initial={editing.point} onDismiss={dismiss} onApply={applyPoint}
      onRemove={editing.point && shop.cards.length > 1 ? removePoint : undefined} />}
    {editing?.kind === "materials" && <A2Materials shop={shop} onDismiss={dismiss} onUploadingChange={onUploadingChange}
      onApply={/** 素材授权不改变碰卡出片的应用开关。 */ (photos: ShopConfig["photos"]): void => apply({ photos })} />}
    {editing?.kind === "preference" && <PreferenceDrawer initial={shop.memberPreference ?? DEFAULT_MEMBER_PREFERENCE}
      validateOnOpen={editing.validate} onDismiss={dismiss}
      onApply={/** 偏好题独立于碰入会的开放状态。 */ memberPreference => apply({ memberPreference })} />}
    {editing?.kind === "platforms" && <PlatformDrawer merchant={shop.merchant} savedTargets={saved.merchant.reviewTargets}
      validateOnOpen={editing.validate} onDismiss={dismiss}
      onApply={/** 保留门店的其他资料。 */ reviewTargets => apply({ merchant: { ...shop.merchant, reviewTargets } })} />}
  </div>;
}
