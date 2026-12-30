/** 保留工作台内评价列表的阅读位置，避免后台更新或关闭详情时整页跳动。 */
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { B2Workspace } from "@/domain/b2/schema";

interface Anchor {
  id: string;
  top: number;
}

const wide = "(min-width: 826px)";

/** 与工作台分栏断点一致，窄屏只由显式选择进入详情。 */
function subscribe(notify: () => void): () => void {
  const media = window.matchMedia?.(wide);
  media?.addEventListener("change", notify);
  return /** 切店时解除订阅。 */ (): void => media?.removeEventListener("change", notify);
}

/** 服务端和无布局环境默认列表优先，避免初次渲染误开详情。 */
export function useWideWorkspace(): boolean {
  return useSyncExternalStore(subscribe, /** 查看是否能同时显示两栏。 */ (): boolean =>
    !!window.matchMedia?.(wide).matches, /** 服务端读取。 */ (): boolean => false);
}

/** 第一条可见评价移入历史时，保留下一条可见评价在列表内的相对位置。 */
export function useListPosition(data: B2Workspace | undefined, mobileDetail: boolean) {
  const list = useRef<HTMLDivElement>(null);
  const anchors = useRef<Anchor[]>([]);
  const restore = useRef<number | undefined>(undefined);
  const hiddenTop = useRef<number | undefined>(undefined);
  const beforeDetail = useCallback(/** 窄屏隐藏列表后，变高的容器会截短末尾的滚动距离。 */ (): void => {
    hiddenTop.current = list.current?.scrollTop;
  }, []);
  useLayoutEffect(/** 返回列表的首帧恢复原位，不等下一次网络刷新。 */ (): void => {
    if (mobileDetail) return;
    if (list.current && hiddenTop.current !== undefined) list.current.scrollTop = hiddenTop.current;
    hiddenTop.current = undefined;
  }, [mobileDetail]);
  const scrollTop = useCallback(/** 撤销时恢复决定前的位置。 */ (): number => list.current?.scrollTop ?? 0, []);
  const restoreOnRefresh = useCallback(/** 先等原评价回到列表，避免滚动位置被短列表截断。 */ (top: number): void => {
    restore.current = top;
  }, []);
  const capture = useCallback(/** 仅记录滚动区域中的可见项。 */ (): void => {
    anchors.current = [];
    const panel = list.current;
    if (!panel?.scrollTop) return;
    const view = panel.getBoundingClientRect();
    for (const row of panel.querySelectorAll<HTMLElement>("[data-feedback-id]")) {
      const { top, bottom } = row.getBoundingClientRect();
      if (top >= view.bottom) break;
      if (bottom > view.top && row.dataset.feedbackId) anchors.current.push({ id: row.dataset.feedbackId, top: top - view.top });
    }
  }, []);
  useLayoutEffect(/** 更新后只滚动列表，不影响广场的顶部和导航。 */ (): void => {
    const panel = list.current;
    if (panel && restore.current !== undefined) {
      panel.scrollTop = restore.current;
      restore.current = undefined;
      anchors.current = [];
      return;
    }
    if (!anchors.current.length || !panel) return;
    const rows = Array.from(panel.querySelectorAll<HTMLElement>("[data-feedback-id]"));
    for (const anchor of anchors.current) {
      const row = rows.find(/** 使用反馈编号找到同一项。 */ (element): boolean => element.dataset.feedbackId === anchor.id);
      if (!row) continue;
      panel.scrollTop += row.getBoundingClientRect().top - panel.getBoundingClientRect().top - anchor.top;
      break;
    }
    anchors.current = [];
  }, [data]);
  const reset = useCallback(/** 新范围始终从第一条开始。 */ (): void => {
    anchors.current = [];
    hiddenTop.current = undefined;
    restore.current = 0;
  }, []);
  return { list, capture, reset, scrollTop, restoreOnRefresh, beforeDetail };
}

/** 后台轮询只更新当前页的内容。相同记录集不打乱阅读顺序，主动刷新恢复最新排序。 */
export function keepPageOrder(current: B2Workspace | undefined, next: B2Workspace): B2Workspace {
  if (!current || current.page !== next.page || current.feedbacks.length !== next.feedbacks.length) return next;
  const incoming = new Map(next.feedbacks.map(/** 当前页新版本。 */ (review) => [review.id, review]));
  if (!current.feedbacks.every(/** 仅相同记录集保序。 */ (review): boolean => incoming.has(review.id))) return next;
  return { ...next, feedbacks: current.feedbacks.map(/** 回填新版本内容。 */ (review) => incoming.get(review.id)!) };
}
