/** 工作台原生模态框生命周期，处理嵌套抽屉与确认框的焦点归还。 */
"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";

/** 挂载时只打开当前层，卸载时优先把焦点还给仍在页面内的触发控件。 */
export function useModal(): RefObject<HTMLDialogElement | null> {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(/** 在浏览器绘制前开启原生焦点约束。 */ () => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    return /** 同步关闭，避免在上层模态框已移除后丢失焦点。 */ () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return ref;
}
