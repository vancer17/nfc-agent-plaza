/** B1 会话内的操作浮层。原生对话框处理焦点和 Escape，操作及授权判断留在当前业务组件。 */
"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from "react";
import styles from "./materials-menu.module.css";

/** 触发器、标题和权限过滤后的按钮均由调用方给出。 */
interface MenuProps {
  label: string;
  heading?: string;
  trigger: ReactNode;
  className: string;
  children: ReactNode;
}

/** 依据可视区域与触发器的位置择边展开，避免被滚动输入框和手机键盘遮挡。 */
export function ActionMenu({ label, heading = label, trigger, className, children }: MenuProps): ReactElement {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);

  /** 宽度先由局部样式决定，再限制在当前可见视口内。 */
  function position(): void {
    const node = menu.current;
    if (!node?.open || !button.current) return;
    const anchor = button.current.getBoundingClientRect();
    const view = window.visualViewport;
    const top = (view?.offsetTop ?? 0) + 8;
    const bottom = top + (view?.height ?? window.innerHeight) - 16;
    const left = (view?.offsetLeft ?? 0) + 8;
    const right = left + (view?.width ?? window.innerWidth) - 16;
    const above = anchor.top - top - 8;
    const below = bottom - anchor.bottom - 8;
    node.style.maxHeight = Math.max(48, above, below) + "px";
    node.style.left = Math.max(left, Math.min(anchor.left, right - node.offsetWidth)) + "px";
    node.style.top = (above >= below ? anchor.top - node.offsetHeight - 8 : anchor.bottom + 8) + "px";
  }
  useEffect(
    /** 只在菜单可见时跟随软键盘、旋转和滚动。 */
    (): (() => void) | undefined => {
      if (!open) return;
      window.addEventListener("resize", position);
      window.addEventListener("scroll", position, true);
      window.visualViewport?.addEventListener("resize", position);
      /** 菜单关闭后解除视口监听。 */
      return (): void => {
        window.removeEventListener("resize", position);
        window.removeEventListener("scroll", position, true);
        window.visualViewport?.removeEventListener("resize", position);
      };
    }, [open],
  );

  /** 使用原生顶层确保相邻面板不会截断操作菜单。 */
  function show(): void {
    if (!menu.current || menu.current.open) return;
    menu.current.showModal();
    setOpen(true);
    position();
  }
  /** 在子按钮的业务逻辑之前关闭菜单，允许下一个表单接管焦点。 */
  function dismiss(event: MouseEvent<HTMLDialogElement>): void {
    const node = event.currentTarget;
    const box = node.getBoundingClientRect();
    const outside = event.clientX < box.left || event.clientX > box.right ||
      event.clientY < box.top || event.clientY > box.bottom;
    if ((event.target instanceof Element && event.target.closest("button")) || (event.target === node && outside)) {
      node.close();
      setOpen(false);
    }
  }
  /** 在可执行操作间移动焦点，同时保留浏览器原生的 Tab 行为。 */
  function navigate(event: KeyboardEvent<HTMLDialogElement>): void {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
    if (!items.length) return;
    const index = items.findIndex(
      /** 找出当前获得焦点的按钮。 */
      (item: HTMLButtonElement): boolean => item === document.activeElement,
    );
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
      (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    event.preventDefault();
    items[next].focus();
  }
  return <>
    <button type="button" ref={button} className={className} aria-label={label} title={label}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id} onClick={show}>{trigger}</button>
    <dialog className={styles.popup} ref={menu} id={id} aria-label={label} onKeyDown={navigate}
      onClickCapture={dismiss} onClose={
        /** Escape 等系统关闭事件和按钮状态同步。 */
        (): void => setOpen(false)
      }>
      <h3>{heading}</h3>{children}
    </dialog>
  </>;
}
