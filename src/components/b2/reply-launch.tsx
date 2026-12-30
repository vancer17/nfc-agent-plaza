/** B2 评价来源。外链必须匹配平台与导入时保存的原地址，查看原评独立于草稿和剪贴板。 */
"use client";

import { useState, type MouseEvent, type ReactElement } from "react";
import { ExternalLink } from "lucide-react";
import type { B2Review } from "@/domain/b2/schema";
import { originalReviewLink } from "@/lib/platform-review-link";
import styles from "./task-editor.module.css";

/** 有可信链接时提供直接访问入口。支持原生应用的平台在尝试唤起后仍保留网页版。 */
export function ReplyLaunch({ review }: { review: B2Review }): ReactElement {
  const [webOnly, setWebOnly] = useState(false);
  if (review.sourceKind !== "platform_review") {
    return <strong>{review.contentKind === "assisted" ? "店内反馈 · 顾客确认稿" : "店内反馈"}</strong>;
  }
  const target = originalReviewLink(review.originalUrl ?? "");
  if (!target || target.platform !== review.platform || target.originalUrl !== review.originalUrl) {
    return <strong>{review.sourceLabel}</strong>;
  }
  /** 首次点击只尝试已解析的移动端原生地址，其他环境沿用链接的浏览器行为。 */
  function launch(event: MouseEvent<HTMLAnchorElement>): void {
    if (webOnly || !target?.app || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (/Android|iPhone|iPad|iPod|Mobile\//iu.test(navigator.userAgent) && !/MicroMessenger|Weibo|\bQQ\//iu.test(navigator.userAgent)) {
      event.preventDefault();
      setWebOnly(true);
      window.location.assign(target.app);
    }
  }
  return <a href={target.originalUrl} className={styles.origin} target="_blank" rel="noopener noreferrer"
    aria-label={"查看" + target.label} title={"查看" + target.label} onClick={launch}>
    {review.sourceLabel}{webOnly && "网页版"}<ExternalLink size={13} aria-hidden="true" />
  </a>;
}
