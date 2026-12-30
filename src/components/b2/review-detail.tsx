/** 预览和已建档评价共用页头与原评，切换时保留翻页按钮和来源的位置。 */
import type { ReactElement } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Ellipsis, Star } from "lucide-react";
import type { B2Review } from "@/domain/b2/schema";
import { b2ReviewTime } from "./api";
import { ReplyLaunch } from "./reply-launch";
import styles from "./task-editor.module.css";

/** 相邻项是否存在与暂时等待请求完成是两种独立状态。 */
export interface ReviewNavigation {
  position?: number;
  count?: number;
  onPrevious?: () => void;
  onNext?: () => void;
  switching?: boolean;
}

/** 编辑器通过回调先保存再切换，预览直接进入目标评价。 */
interface HeaderProps extends ReviewNavigation {
  title: string;
  onDismiss?: () => void;
  onMore?: () => void;
  locked?: boolean;
}

/** 等待读取时阻止重复操作，始终保留真正的首尾边界提示。 */
export function ReviewHeader({
  title, position, count, switching, locked, onPrevious, onNext, onDismiss, onMore,
}: HeaderProps): ReactElement {
  return <header className={styles.header}>
    {onDismiss && <button className={styles.back} type="button" disabled={locked} onClick={onDismiss}>
      <ArrowLeft size={16} aria-hidden="true" />列表
    </button>}
    <h2>{title}</h2>
    <div className={styles.stepper}>
      {position && count ? <span>{position} / {count}</span> : null}
      <button type="button" aria-label="上一条" disabled={!onPrevious || locked || switching}
        data-waiting={switching && !!onPrevious && !locked} onClick={onPrevious}>
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <button type="button" aria-label="下一条" disabled={!onNext || locked || switching}
        data-waiting={switching && !!onNext && !locked} onClick={onNext}>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      {onMore && <button type="button" aria-label="更多" title="更多" disabled={locked} className={styles.more} onClick={onMore}>
        <Ellipsis size={18} aria-hidden="true" />
      </button>}
    </div>
  </header>;
}

/** 原评的评分、外链和全文只取自当前评价。 */
export function OriginalReview({ review }: { review: B2Review }): ReactElement {
  return <section className={styles.original} aria-label="顾客反馈原文">
    <div className={styles.meta}>
      <ReplyLaunch review={review} />
      {review.score === null ? <span>无评分</span> :
        <span className={styles.stars} role="img" aria-label={review.score + " 星"}>
          {[1, 2, 3, 4, 5].map(/** 保留顾客的实际评分。 */ (n: number): ReactElement =>
            <Star key={n} size={15} aria-hidden="true" fill="currentColor"
              className={n <= (review.score ?? 0) ? styles.rated : undefined} />)}
        </span>}
      <time dateTime={review.submitted ?? undefined}>{b2ReviewTime(review)}</time>
    </div>
    <blockquote>{review.text}</blockquote>
  </section>;
}
