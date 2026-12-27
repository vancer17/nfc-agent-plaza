/** 商户工作台离开保护。链接走捕获阶段，门店范围等程序化导航复用同一个确认回调。 */
"use client";

import { useCallback, useEffect } from "react";

/** 有待提交输入时请求浏览器在关闭或刷新页面前提醒用户。 */
export function useUnloadWarning(enabled: boolean): void {
  useEffect(/** 只在编辑期间订阅，避免影响正常浏览的往返缓存。 */ () => {
    if (!enabled) return;
    /** 使用浏览器内建的离开确认。 */
    function warn(event: BeforeUnloadEvent): void {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warn);
    return /** 移除当前编辑会话的监听。 */ () => window.removeEventListener("beforeunload", warn);
  }, [enabled]);
}

/** 有提示文案时拦截站内跳转，仅在经营者确认离开后执行草稿清理。 */
export function useUnsavedGuard(message: string, onDiscard?: () => void): () => boolean {
  useUnloadWarning(Boolean(message));
  const confirmLeave = useCallback(/** 返回调用方是否可以继续导航。 */ (): boolean => {
    if (!message) return true;
    if (!window.confirm(message)) return false;
    onDiscard?.();
    return true;
  }, [message, onDiscard]);

  useEffect(/** Next 站内链接跳转不会触发 beforeunload。 */ () => {
    if (!message) return;
    /** 仅保护同窗站内跳转，允许页内定位、下载及打开新窗口。 */
    function guardLink(event: MouseEvent): void {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const { origin, pathname, search } = window.location;
      if (link.origin !== origin || (link.pathname === pathname && link.search === search)) return;
      if (!confirmLeave()) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    document.addEventListener("click", guardLink, true);
    return /** 离开工作区或保存后停止拦截。 */ () => document.removeEventListener("click", guardLink, true);
  }, [message, confirmLeave]);
  return confirmLeave;
}
