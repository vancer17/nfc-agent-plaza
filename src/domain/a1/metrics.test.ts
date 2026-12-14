/**
 * A1 商家指标派生测试。
 *
 * 验证公开草稿、内部反馈、点位和标签均从权威事实派生。
 */
import { describe, expect, it } from "vitest";
import { deriveA1MerchantMetrics } from "./metrics";
import type { ReviewFeedback, TapEvent } from "./schema";

/** 构造一条用于指标测试的触碰事件。 */
function createTap(pointId: string, eventId: string): TapEvent {
  return {
    eventId,
    source: "card_open",
    cardId: "N8D2A1",
    merchantId: "merchant_noodle",
    pointId,
    pointType: "table",
    tapTime: "2026-12-06T10:00:00.000Z",
    actionSelected: "experience",
    tagsSelected: [],
    score: 4,
    taskCompleted: true,
    dropoffScreen: null,
  };
}

/** 构造一条用于指标测试的反馈。 */
function createFeedback(
  tapEventId: string,
  tagIds: string[],
  status: ReviewFeedback["status"],
): ReviewFeedback {
  return {
    feedbackId: crypto.randomUUID(),
    tapEventId,
    merchantId: "merchant_noodle",
    score: 4,
    itemId: "beef_noodle",
    tagIds,
    text: "体验不错。",
    status,
    createdAt: "2026-12-06T10:01:00.000Z",
    confirmedAt: "2026-12-06T10:01:00.000Z",
  };
}

describe("deriveA1MerchantMetrics" /** 验证工作台指标不包含重复汇总来源。 */, () => {
  it("从触碰和反馈派生全部指标" /** 验证计数和分组结果。 */, () => {
    const tapEvents = [
      createTap("table", "event-1"),
      createTap("table", "event-2"),
      createTap("counter", "event-3"),
    ];
    const feedbacks = [
      createFeedback("event-1", ["restaurant_wait_time"], "public_draft"),
      createFeedback("event-3", ["restaurant_service"], "internal_feedback"),
    ];

    const metrics = deriveA1MerchantMetrics(tapEvents, feedbacks);
    expect(metrics.tapCount).toBe(3);
    expect(metrics.publicDraftCount).toBe(1);
    expect(metrics.internalFeedbackCount).toBe(1);
    expect(metrics.tagCount).toBe(2);
    expect(metrics.pointCounts.get("table")).toBe(2);
    expect(metrics.pointCounts.get("counter")).toBe(1);
  });
});
