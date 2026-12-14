/**
 * A1 浏览器内存演示数据域。
 *
 * 保存匿名触碰事件和顾客反馈，供顾客端与商家端在同一浏览器会话中共享。
 * 不写入 localStorage，刷新页面即恢复空数据，满足重复演示要求。
 */
"use client";

import { create } from "zustand";
import { createAnonymousId } from "@/lib/anonymous-id";
import {
  REVIEW_FEEDBACK_STATUS,
  TAP_SOURCE,
  type NfcCard,
  type ReviewDraftResponse,
  type ReviewFeedback,
  type TapEvent,
} from "@/domain/a1/schema";

/** 高分草稿确认后写入演示 Store 所需的数据。 */
export interface SavePublicDraftInput {
  /** 来源触碰事件。 */
  tapEvent: TapEvent;
  /** 顾客评分。 */
  score: number;
  /** 顾客选择的体验项目。 */
  itemId: string | null;
  /** 服务端确认过的草稿。 */
  draft: ReviewDraftResponse;
  /** 顾客最终编辑并确认的文本。 */
  text: string;
}

/** 低分内部反馈写入演示 Store 所需的数据。 */
export interface SaveInternalFeedbackInput {
  /** 来源触碰事件。 */
  tapEvent: TapEvent;
  /** 顾客评分。 */
  score: number;
  /** 顾客填写的内部反馈。 */
  text: string;
}

/** A1 Demo 的 Store 状态与命令。 */
export interface DemoStore {
  /** 当前浏览器会话中的匿名触碰事件。 */
  tapEvents: TapEvent[];
  /** 当前浏览器会话中的高分草稿和低分反馈。 */
  feedbacks: ReviewFeedback[];
  /** 确保同一张卡片当前演示会话只产生一条触碰事件。 */
  ensureTapEvent: (card: NfcCard) => TapEvent;
  /** 用户显式开始场景演示时创建独立的模拟触碰。 */
  startScenarioDemo: (card: NfcCard) => TapEvent;
  /** 更新顾客选择的入口与评分。 */
  recordAction: (eventId: string, action: string, score: number | null) => void;
  /** 更新顾客主动选择的体验标签。 */
  recordTags: (eventId: string, tagIds: string[]) => void;
  /** 记录顾客离开时所在阶段。 */
  recordDropoff: (eventId: string, screen: string) => void;
  /** 保存已确认的高分公开表达草稿。 */
  savePublicDraft: (input: SavePublicDraftInput) => ReviewFeedback;
  /** 保存低分内部反馈。 */
  saveInternalFeedback: (input: SaveInternalFeedbackInput) => ReviewFeedback;
  /** 清空当前浏览器会话中的全部 Demo 数据。 */
  resetDemo: () => void;
}

/** 创建一条全新的匿名触碰事件。 */
function createTapEvent(card: NfcCard, source: TapEvent["source"]): TapEvent {
  return {
    eventId: createAnonymousId(),
    source,
    cardId: card.cardId,
    merchantId: card.merchantId,
    pointId: card.pointId,
    pointType: card.pointType,
    tapTime: new Date().toISOString(),
    actionSelected: null,
    tagsSelected: [],
    score: null,
    taskCompleted: false,
    dropoffScreen: null,
  };
}

/** 创建一条从现有触碰事件派生的反馈。 */
function createFeedback(
  tapEvent: TapEvent,
  score: number,
  itemId: string | null,
  tagIds: string[],
  text: string,
  status: ReviewFeedback["status"],
): ReviewFeedback {
  return {
    feedbackId: createAnonymousId(),
    tapEventId: tapEvent.eventId,
    merchantId: tapEvent.merchantId,
    score,
    itemId,
    tagIds,
    text,
    status,
    createdAt: new Date().toISOString(),
    confirmedAt:
      status === REVIEW_FEEDBACK_STATUS.PUBLIC_DRAFT
        ? new Date().toISOString()
        : null,
  };
}

/** A1 Demo 的 Zustand Store。 */
export const useDemoStore = create<DemoStore>()(
  /** 初始化内存状态并暴露匿名数据命令。 */
  (set, get) => ({
    tapEvents: [],
    feedbacks: [],
    ensureTapEvent: (card) => {
      const existing = [...get().tapEvents].reverse().find(
        /** 查找当前卡片尚未完成的触碰事件。 */
        (event) =>
          event.source === TAP_SOURCE.CARD_OPEN &&
          event.cardId === card.cardId &&
          !event.taskCompleted,
      );
      if (existing) return existing;

      const event = createTapEvent(card, TAP_SOURCE.CARD_OPEN);
      /** 将新触碰事件追加到匿名 Demo 会话。 */
      set(
        /** 在现有事件序列末尾追加新触碰。 */
        (state) => ({ tapEvents: [...state.tapEvents, event] }),
      );
      return event;
    },
    startScenarioDemo: (card) => {
      const event = createTapEvent(card, TAP_SOURCE.SCENARIO_DEMO);
      set((state) => ({ tapEvents: [...state.tapEvents, event] }));
      return event;
    },
    recordAction: (eventId, action, score) => {
      /** 仅更新目标触碰事件的动作和评分。 */
      set(
        /** 将动作写回指定匿名触碰事件。 */
        (state) => ({
          tapEvents: state.tapEvents.map(
            /** 仅替换目标事件的动作和评分。 */
            (event) =>
              event.eventId === eventId
                ? { ...event, actionSelected: action, score }
                : event,
          ),
        }),
      );
    },
    recordTags: (eventId, tagIds) => {
      /** 保存顾客主动勾选的标准标签。 */
      set(
        /** 将顾客标签写回匿名触碰事实。 */
        (state) => ({
          tapEvents: state.tapEvents.map(
            /** 仅更新目标事件的标签集合。 */
            (event) =>
              event.eventId === eventId
                ? { ...event, tagsSelected: tagIds }
                : event,
          ),
        }),
      );
    },
    recordDropoff: (eventId, screen) => {
      /** 记录离页阶段，避免覆盖已完成事件。 */
      set(
        /** 将离页阶段写回匿名触碰事实。 */
        (state) => ({
          tapEvents: state.tapEvents.map(
            /** 仅更新目标事件的离开页面。 */
            (event) =>
              event.eventId === eventId
                ? { ...event, dropoffScreen: screen }
                : event,
          ),
        }),
      );
    },
    savePublicDraft: (input) => {
      const existing = get().feedbacks.find(
        /** 避免同一触碰重复写入公开草稿。 */
        (feedback) =>
          feedback.tapEventId === input.tapEvent.eventId &&
          feedback.status === REVIEW_FEEDBACK_STATUS.PUBLIC_DRAFT,
      );
      if (existing) return existing;

      const feedback = createFeedback(
        input.tapEvent,
        input.score,
        input.itemId,
        input.draft.sourceTagIds,
        input.text.trim(),
        REVIEW_FEEDBACK_STATUS.PUBLIC_DRAFT,
      );
      /** 写入高分草稿并把触碰事件标记为完成。 */
      set(
        /** 保存草稿并完成对应触碰事件。 */
        (state) => ({
          feedbacks: [...state.feedbacks, feedback],
          tapEvents: state.tapEvents.map(
            /** 将目标触碰标记为已完成。 */
            (event) =>
              event.eventId === input.tapEvent.eventId
                ? { ...event, taskCompleted: true }
                : event,
          ),
        }),
      );
      return feedback;
    },
    saveInternalFeedback: (input) => {
      const existing = get().feedbacks.find(
        /** 避免同一触碰重复写入内部反馈。 */
        (feedback) =>
          feedback.tapEventId === input.tapEvent.eventId &&
          feedback.status === REVIEW_FEEDBACK_STATUS.INTERNAL_FEEDBACK,
      );
      if (existing) return existing;

      const feedback = createFeedback(
        input.tapEvent,
        input.score,
        null,
        [],
        input.text.trim(),
        REVIEW_FEEDBACK_STATUS.INTERNAL_FEEDBACK,
      );
      /** 写入内部反馈并把触碰事件标记为完成。 */
      set(
        /** 保存内部反馈并完成对应触碰事件。 */
        (state) => ({
          feedbacks: [...state.feedbacks, feedback],
          tapEvents: state.tapEvents.map(
            /** 将目标触碰标记为已完成。 */
            (event) =>
              event.eventId === input.tapEvent.eventId
                ? { ...event, taskCompleted: true }
                : event,
          ),
        }),
      );
      return feedback;
    },
    resetDemo: () => {
      /** 清空本次浏览器会话内的匿名事件。 */
      set({ tapEvents: [], feedbacks: [] });
    },
  }),
);
