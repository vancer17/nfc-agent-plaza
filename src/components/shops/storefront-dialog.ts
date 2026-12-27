/** 门店预览、图库、大图和地图共用原生对话框，逐层返回，保留原页面的地址和焦点。 */
"use client";

import { useEffectEvent, useId, useLayoutEffect, useRef, type DialogHTMLAttributes } from "react";

function dialogStack(state: { storefrontDialogs?: string[] } | null): string[] {
  return Array.isArray(state?.storefrontDialogs) ? state.storefrontDialogs : [];
}

/** 每个弹窗按需挂载。历史记录只写弹窗标识，不写照片、坐标或编辑草稿。 */
export function useStorefrontDialog(onDismiss: () => void, trackBack = true, fallbackHash?: string) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const afterBack = useEffectEvent(onDismiss);
  const closing = useRef(false);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    const openingUrl = window.location.href;
    dialog.showModal();
    const stack = dialogStack(history.state);
    if (trackBack && !stack.includes(id)) {
      history.pushState({ ...history.state, storefrontDialogs: [...stack, id] }, "");
    }
    /** 浏览器回到栏目锚点后可能再次清空焦点。只在原页且未聚焦其他控件时补回触发按钮。 */
    function restoreAnchorFocus(): void {
      if (window.location.href === openingUrl && document.activeElement === document.body &&
          trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    }
    /** 仅关闭历史栈中已退出的弹窗，等浏览器处理完锚点后再检查焦点。 */
    function pop(event: PopStateEvent): void {
      if (dialogStack(event.state).includes(id)) return;
      // 未安装 App 时 Chrome 新增同页锚点，退回原面板记录并保留输入及备用链接。
      if (fallbackHash && !event.state && window.location.hash === fallbackHash && window.location.href !== openingUrl) {
        history.back();
        return;
      }
      afterBack();
      if (window.location.hash) window.requestAnimationFrame(restoreAnchorFocus);
    }
    if (trackBack) window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("popstate", pop);
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [id, trackBack, fallbackHash]);

  function dismiss() {
    if (closing.current) return;
    closing.current = true;
    if (trackBack && dialogStack(history.state).at(-1) === id) history.back();
    else onDismiss();
  }

  const dialogProps = {
    ref,
    onCancel(event) { event.preventDefault(); event.stopPropagation(); dismiss(); },
    onClose(event) { event.stopPropagation(); },
    onClick(event) { if (event.target === event.currentTarget) dismiss(); },
  } satisfies DialogHTMLAttributes<HTMLDialogElement> & { ref: typeof ref };
  return { dialogProps, dismiss };
}
