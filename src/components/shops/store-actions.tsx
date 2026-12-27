/** 单店的已发布入口、草稿预览和保存区。分享只接收已保存快照，预览使用当前表单。 */
"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
import { Check, Ellipsis, Eye, PauseCircle } from "lucide-react";
import { merchantExperienceHref } from "@/components/agent-experience/merchant-experience";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import type { ShopConfig } from "@/domain/shops";
import { StoreShareButton, WorkspaceExperienceLink } from "./storefront-links";
import { CATEGORY_LABELS, STATUS_LABELS } from "./shop-admin";
import styles from "./stores.module.css";
import layout from "./directory-editor.module.css";

/** 页头用已发布的门店身份执行真实体验和暂停操作。 */
interface HeaderProps {
  saved: ShopConfig;
  dirty: boolean;
  locked: boolean;
  onPreview: () => void;
  onPause: () => void;
}

/** 低频操作收纳在菜单内，暂停前给出入口失效和未保存内容的影响。 */
export function StoreHeader({ saved, dirty, locked, onPreview, onPause }: HeaderProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  /** 键盘关闭菜单时归还焦点。 */
  function close(): void {
    setOpen(false);
    trigger.current?.focus();
  }

  useEffect(/** 菜单外点击或移出焦点时自动收起。 */ () => {
    if (!open) return;
    /** 允许点击菜单内的链接和暂停按钮。 */
    function outside(event: Event): void {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    }
    /** 保留键盘用户的上下文。 */
    function escape(event: KeyboardEvent): void {
      if (event.key === "Escape") close();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return /** 菜单关闭时卸载全局事件。 */ () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  /** 关闭菜单后再打开确认，取消时焦点回到原触发器。 */
  function askPause(): void {
    close();
    setConfirm(true);
  }

  /** 复用整店保存逻辑，业务校验失败时门店保持当前状态。 */
  function pause(): void {
    setConfirm(false);
    onPause();
  }

  return <header className={layout.detailLine}>
    <div>
      <div className={styles.titleRow}><h1>{saved.merchant.name}</h1>
        <span className={styles.status} data-state={saved.status}>{STATUS_LABELS[saved.status]}</span>
      </div>
      <p>{CATEGORY_LABELS[saved.merchant.category]} · {saved.cards.length} 个实体点位</p>
    </div>
    <div className={layout.headerActions}>
      <button className="b-button-secondary" type="button" aria-label="预览门店首页" aria-haspopup="dialog" disabled={locked} onClick={onPreview}>
        <Eye size={16} aria-hidden="true" />预览
      </button>
      <StoreShareButton saved={saved} />
      {saved.status === "active" && <div className={layout.more} ref={menu}>
        <button ref={trigger} type="button" className="b-button-secondary" aria-label="更多操作" aria-expanded={open}
          disabled={locked} onClick={/** 保持点击同一按钮可开关。 */ () => setOpen(!open)}><Ellipsis size={19} /></button>
        {open && <div className={layout.moreList}>
          <WorkspaceExperienceLink href={merchantExperienceHref(saved.merchant.id)} />
          <small>体验会记录访问和实际操作</small>
          <button type="button" className={styles.subtleDanger} onClick={askPause} disabled={locked}>
            <PauseCircle size={15} aria-hidden="true" />{dirty ? "保存并暂停门店" : "暂停门店"}
          </button>
        </div>}
      </div>}
    </div>
    {confirm && <ConfirmDialog title="暂停门店？" confirmLabel="确认暂停" onConfirm={pause}
      onCancel={/** 取消不更改配置。 */ () => setConfirm(false)}>
      {dirty && "当前修改将一起保存。"}暂停后，顾客将无法通过门店主页、二维码或 NFC 卡访问本店。可随时恢复。
    </ConfirmDialog>}
  </header>;
}

/** 保存状态只出现一次。已发布且无修改时不保留占位工具栏。 */
interface StoreSaveBarProps {
  saved: ShopConfig;
  busy: boolean;
  uploading: boolean;
  dirty: boolean;
  notice: string;
  error: string;
  onReset: () => void;
  onReload: () => void;
  onSave: (status: ShopConfig["status"]) => void;
}

/** 草稿可独立保存或直接发布，暂停时允许更新资料而不恢复门店。 */
export function StoreSaveBar({ saved, busy, uploading, dirty, notice, error, onSave, onReset, onReload }: StoreSaveBarProps): ReactElement | null {
  const active = saved.status === "active";
  const draft = saved.status === "draft";
  const locked = busy || uploading;
  if (active && !dirty && !locked && !error && !notice) return null;
  return <div className={styles.saveBar} data-compact={active && !dirty && !locked && !error || undefined}>
    {error && <div role="alert" className={styles.error}>{error} {error.includes("重新载入") &&
      <button type="button" className={styles.textAction} onClick={onReload}>重新载入门店</button>}</div>}
    {notice && <p role="status" className={styles.notice}><Check size={16} aria-hidden="true" />{notice}</p>}
    {(!active || dirty || locked) && <div className={layout.saveLine}>
      <span className={layout.saveStatus} data-dirty={dirty || undefined} role="status">
        {uploading ? "正在上传照片…" : busy ? "正在保存…" : dirty ? "有未保存的修改" : draft ? "草稿尚未发布" : "顾客入口已关闭"}
      </span>
      <div className={styles.actions}>
        {dirty && <>
          <button className={styles.textAction} disabled={locked} type="button" onClick={onReset}>取消修改</button>
          <button className={active ? "b-button-primary" : "b-button-secondary"} type="button" disabled={locked}
            onClick={/** 保持原有发布状态。 */ () => onSave(saved.status)}>{draft ? "保存草稿" : "保存修改"}</button>
        </>}
        {!active && <button className="b-button-primary" type="button" disabled={locked}
          onClick={/** 发布或恢复时同时保存表单。 */ () => onSave("active")}>{draft ? "发布门店" : "恢复门店"}</button>}
      </div>
    </div>}
  </div>;
}
