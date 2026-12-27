/** 门店相册内的低频操作。封面、主图和单图共用菜单，先收起菜单再打开下一层抽屉或确认。 */
"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import styles from "./catalog-album.module.css";

/** 调用方根据当前照片的归属和状态提供操作，菜单不自行改动草稿。 */
interface PhotoActionsProps {
  kind: "photo" | "main" | "cover";
  label: string;
  disabled: boolean;
  actions: { label: string; danger?: boolean; onSelect: () => void }[];
}

/** 仅在展开时监听外部点击。嵌套在项目抽屉内时，Esc 只收起菜单。 */
export function PhotoActions({ kind, label, disabled, actions }: PhotoActionsProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);

  useEffect(/** 点击别处或将焦点移出按钮组时收起菜单。 */ (): (() => void) | undefined => {
    if (!open) return;
    /** 内部按钮自行处理收起和后续操作。 */
    function outside(event: Event): void {
      if (event.target instanceof Node && !host.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return /** 仅当前打开的菜单需要监听。 */ (): void => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  /** 底部靠近保存栏时向上展开，避免菜单被滚动区域裁切。 */
  function toggle(): void {
    const rect = trigger.current?.getBoundingClientRect();
    if (rect) setAbove(rect.bottom + 235 > window.innerHeight && rect.top > 205);
    setOpen(!open);
  }

  /** 后续对话框关闭时可将焦点交还原触发按钮。 */
  function close(): void {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  /** Esc 优先处理当前按钮组，保留外层未提交的项目。 */
  function escape(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  return <div ref={host} className={styles.photoActions} data-kind={kind} onKeyDown={escape}>
    <button ref={trigger} type="button" className={styles.trigger} aria-label={label} aria-expanded={open}
      disabled={disabled} onClick={toggle}>
      {kind === "main" ? <>主图<ChevronDown size={13} aria-hidden="true" /></> : <Ellipsis size={17} aria-hidden="true" />}
    </button>
    {open && <div role="group" aria-label={label} className={styles.menu} data-above={above}>
      {actions.map(/** 归还焦点后执行当前菜单项。 */ (action): ReactElement =>
        <button type="button" key={action.label} data-danger={action.danger} disabled={disabled}
          onClick={/** 收起菜单不会阻止原生文件选择器的用户手势。 */ (): void => { close(); action.onSelect(); }}>
          {action.label}
        </button>)}
    </div>}
  </div>;
}
