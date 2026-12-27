/** 商家操作仅回到已导入的原内容，不复用顾客端写评价入口。 */
"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { B2Review } from "@/domain/b2/schema";
import { originalReviewLink } from "@/lib/platform-review-link";
import styles from "./import-dialog.module.css";

interface LaunchProps {
  review: B2Review;
  copy: () => Promise<boolean>;
  disabled: boolean;
}

export function ReplyLaunch({ review, copy, disabled }: LaunchProps) {
  const [hint, setHint] = useState("");
  const revision = useRef(0);
  useLayoutEffect(() => () => { revision.current++; }, [review.id, review.originalUrl]);
  if (review.sourceKind !== "platform_review") return null;
  const link = originalReviewLink(review.originalUrl ?? "");
  const target = link && link.platform === review.platform && link.originalUrl === review.originalUrl ? link : undefined;
  const placeholder = review.platform === "dianping" || review.platform === "meituan";
  if (!target && !placeholder) return null;

  /** 仅在复制成功且仍查看同一条记录时跳转。剪贴板受限时保留独立原文入口。 */
  async function open(): Promise<void> {
    if (!target) return;
    const current = revision.current;
    const copied = await copy();
    if (current !== revision.current) return;
    if (!copied || navigator.userActivation?.isActive === false) {
      setHint(copied ? "已复制，请手动打开。" : "请手动复制回复。");
      return;
    }
    const mobile = /Android|iPhone|iPad|iPod|Mobile\//iu.test(navigator.userAgent);
    if (mobile && target.app && !/MicroMessenger|Weibo|\bQQ\//iu.test(navigator.userAgent)) {
      setHint("未打开 App 时可查看网页版。");
      window.location.assign(target.app);
    } else {
      setHint("若新窗口被拦截，可手动打开。");
      window.open(target.originalUrl, "_blank", "noopener,noreferrer");
    }
  }

  return <div className={styles.launch}>
    {placeholder && <button type="button" disabled className="b-button-secondary">评价管理（暂未开放）</button>}
    {target && <>
      <button type="button" className="b-button-primary" disabled={disabled} onClick={() => void open()}>
        复制并查看{target.label}<ArrowUpRight size={14} aria-hidden="true" />
      </button>
      {hint && <p role="status">{hint}<a href={target.originalUrl} target="_blank" rel="noopener noreferrer">打开{target.label}</a></p>}
    </>}
  </div>;
}
