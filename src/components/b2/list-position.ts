/** 服务端重新排序后保持经营者正在阅读的位置，分页和筛选时显式回到列表顶部。 */
import { useCallback, useLayoutEffect, useRef } from "react";
import type { B2Workspace } from "@/domain/b2/schema";

interface Anchor {
  id: string;
  top: number;
}

/** 第一条可见评价被移入历史时，保留下一条可见评价的相对位置。 */
export function useListPosition(data?: B2Workspace) {
  const list = useRef<HTMLElement>(null);
  const anchors = useRef<Anchor[]>([]);
  const capture = useCallback(() => {
    anchors.current = [];
    const panel = list.current;
    if (!panel || panel.getBoundingClientRect().top >= 0) return;
    for (const row of panel.querySelectorAll<HTMLElement>("[data-feedback-id]")) {
      const { top, bottom } = row.getBoundingClientRect();
      if (top >= window.innerHeight) break;
      if (bottom > 65 && row.dataset.feedbackId) anchors.current.push({ id: row.dataset.feedbackId, top });
    }
  }, []);
  useLayoutEffect(() => {
    if (!anchors.current.length) return;
    const rows = list.current?.querySelectorAll<HTMLElement>("[data-feedback-id]") ?? [];
    for (const anchor of anchors.current) {
      const row = Array.from(rows).find(element => element.dataset.feedbackId === anchor.id);
      if (!row) continue;
      const delta = row.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: "instant" });
      break;
    }
    anchors.current = [];
  }, [data]);
  return { list, capture };
}

/** 后台轮询只更新当前页的内容。相同记录集不打乱阅读顺序，主动刷新恢复最新排序。 */
export function keepPageOrder(current: B2Workspace | undefined, next: B2Workspace): B2Workspace {
  if (!current || current.page !== next.page || current.feedbacks.length !== next.feedbacks.length) return next;
  const incoming = new Map(next.feedbacks.map(review => [review.id, review]));
  if (!current.feedbacks.every(review => incoming.has(review.id))) return next;
  return { ...next, feedbacks: current.feedbacks.map(review => incoming.get(review.id)!) };
}
