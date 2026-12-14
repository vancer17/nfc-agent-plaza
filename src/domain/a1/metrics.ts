/**
 * A1 商家侧指标派生域。
 *
 * 所有数字都从 TapEvent 和 ReviewFeedback 实时派生，不维护第二份汇总事实。
 */
import {
  REVIEW_FEEDBACK_STATUS,
  type ReviewFeedback,
  type TapEvent,
} from "./schema";

/** A1 商家工作台使用的派生指标。 */
export interface A1MerchantMetrics {
  /** 当前会话真实触碰量。 */
  tapCount: number;
  /** 顾客主动确认的公开表达草稿数量。 */
  publicDraftCount: number;
  /** 仅商家可见的低分反馈数量。 */
  internalFeedbackCount: number;
  /** 出现过的标准标签数量。 */
  tagCount: number;
  /** 按点位聚合的触碰次数。 */
  pointCounts: ReadonlyMap<string, number>;
  /** 按标准标签聚合的出现次数。 */
  tagCounts: ReadonlyMap<string, number>;
}

/** 从匿名触碰和反馈事实派生 A1 工作台指标。 */
export function deriveA1MerchantMetrics(
  tapEvents: TapEvent[],
  feedbacks: ReviewFeedback[],
): A1MerchantMetrics {
  const pointCounts = new Map<string, number>();
  for (const event of tapEvents) {
    pointCounts.set(event.pointId, (pointCounts.get(event.pointId) ?? 0) + 1);
  }

  const tagCounts = new Map<string, number>();
  let publicDraftCount = 0;
  let internalFeedbackCount = 0;
  for (const feedback of feedbacks) {
    if (feedback.status === REVIEW_FEEDBACK_STATUS.PUBLIC_DRAFT) {
      publicDraftCount += 1;
    } else {
      internalFeedbackCount += 1;
    }
    for (const tagId of feedback.tagIds) {
      tagCounts.set(tagId, (tagCounts.get(tagId) ?? 0) + 1);
    }
  }

  return {
    tapCount: tapEvents.length,
    publicDraftCount,
    internalFeedbackCount,
    tagCount: tagCounts.size,
    pointCounts,
    tagCounts,
  };
}
