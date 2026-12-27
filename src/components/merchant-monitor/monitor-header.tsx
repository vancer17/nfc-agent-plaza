/** 门店监控复用经营管理的标题和门店选择器。监控操作与筛选表单各自独立。 */
"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Ellipsis, PanelLeft, Save, Undo2 } from "lucide-react";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { ShopScopeSelect } from "@/components/merchant-dashboard/shop-scope-select";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import type { Layers } from "./analysis-feed";
import styles from "./monitor-header.module.css";

/** 已授权门店与当前范围，存在布局草稿时由监控墙负责确认离开。 */
interface HeadingProps {
  shops: { id: string; name: string }[];
  shopId?: string;
  confirmLeave?: () => boolean;
  children?: ReactNode;
}

/** 监控首屏、暂停预览和监控墙均走同一范围选择器。 */
export function MonitorHeading({ shops, shopId, confirmLeave, children }: HeadingProps) {
  const header = <MerchantPageHeader title="门店监控">
    {shops.length > 0 && <ShopScopeSelect action={MERCHANT_ROUTES.MONITOR} shops={shops} selected={shopId} confirmLeave={confirmLeave} />}
    {children}
  </MerchantPageHeader>;
  return children ? <div className={styles.heading}>{header}</div> : header;
}

interface Props extends HeadingProps {
  heat: Layers["heat"];
  onHeat: (mode: Layers["heat"]) => void;
  changed: boolean;
  saving: boolean;
  compact: boolean;
  treeOpen: boolean;
  onToggleTree: () => void;
  onReset: () => void;
  onSave: () => void;
  canHeat: boolean;
  hasMenu: boolean;
}

/** 由实时监控状态决定可用的布局操作、热力图和机位菜单。 */
export function MonitorHeader({ shops, shopId, confirmLeave, heat, onHeat, changed, saving, compact, treeOpen, onToggleTree,
  onReset, onSave, canHeat, hasMenu, children }: Props) {
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLDivElement>(null);
  const [lastMode, setLastMode] = useState<Exclude<Layers["heat"], "off">>("dwell");

  if (open && !hasMenu && !changed) setOpen(false);

  useEffect(() => {
    if (!open) return;
    const panel = more.current;
    function outside(event: Event) {
      if (!panel?.contains(event.target as Node)) setOpen(false);
    }
    function close(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      panel?.querySelector("button")?.focus();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", close, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", close, true);
    };
  }, [open]);

  const edits = changed && <>
    <button type="button" disabled={saving} onClick={onReset} aria-label="还原布局" title="还原布局">
      <Undo2 /><span>还原布局</span>
    </button>
    <button type="button" disabled={saving} onClick={onSave} className={styles.save}>
      <Save />{saving ? "保存中" : "保存布局"}
    </button>
  </>;
  const modes = canHeat && heat !== "off" && <div className={styles.modes} role="group" aria-label="热力图类型">
    {([["dwell", "近期停留", "近 5 分钟停留"], ["passages", "近期经过", "近 5 分钟经过"],
      ["daily", "今日停留", "今日累计停留"]] as const).map(([value, label, title]) =>
      <button type="button" key={value} aria-pressed={heat === value} title={title}
        onClick={() => { setLastMode(value); onHeat(value); }}>{label}</button>)}
  </div>;

  return <MonitorHeading shops={shops} shopId={shopId} confirmLeave={confirmLeave}>
    <div className={styles.actions}>
      {compact && <button type="button" aria-expanded={treeOpen} aria-label="机位列表" title="机位列表" onClick={onToggleTree}>
        <PanelLeft />
      </button>}
      {changed && <div className={styles.edit}>{edits}</div>}
      {canHeat && <button className={styles.heat} type="button" aria-pressed={heat !== "off"}
        onClick={() => onHeat(heat === "off" ? lastMode : "off")}>热力图<i /></button>}
      {modes}
      {(hasMenu || changed) && <div className={styles.popup} data-edits-only={!hasMenu} ref={more}>
        <button type="button" aria-label="更多操作" title="更多操作" aria-expanded={open}
          onClick={() => setOpen(!open)}><Ellipsis /></button>
        {open && <div className={styles.menu} onClick={event => {
          const action = (event.target as Element).closest("button");
          if (action?.getAttribute("aria-haspopup") === "dialog") more.current?.querySelector("button")?.focus();
          if (action) setOpen(false);
        }}>
          {children}
          {modes}
          {changed && <div className={styles.secondary}>{edits}</div>}
        </div>}
      </div>}
    </div>
  </MonitorHeading>;
}
