/**
 * A1 顾客体验流程状态域。
 *
 * 本文件只负责评分、项目选择、标签选择、草稿确认和低分反馈的纯状态转换，
 * 不访问网络、浏览器存储或 React 组件内部状态。
 */
import { DRAFT_MAX_LENGTH, NOTE_MAX_LENGTH, truncateGraphemes } from "./draft-text";
import type { ReviewDraftResponse } from "./schema";

/** A1 顾客页面当前所处的业务阶段。 */
export const A1_SCREEN = {
  /** 选择 1–5 星评分。 */
  RATING: "rating",
  /** 选择体验项目和标签。 */
  DETAILS: "details",
  /** 查看、编辑并确认公开草稿。 */
  DRAFT: "draft",
  /** 填写仅商家可见的低分反馈。 */
  PRIVATE_FEEDBACK: "private_feedback",
  /** 完成提交或复制后的成功状态。 */
  SUBMITTED: "submitted",
} as const;

/** A1 页面阶段字面量联合类型。 */
export type A1Screen = (typeof A1_SCREEN)[keyof typeof A1_SCREEN];

/** A1 页面在一次演示会话中的完整前端状态。 */
export interface A1FlowState {
  /** 当前业务阶段。 */
  screen: A1Screen;
  /** 顾客评分，尚未评分时为空。 */
  rating: number | null;
  /** 顾客选择的体验项目。 */
  itemId: string | null;
  /** 顾客选择的稳定标签标识。 */
  selectedTagIds: string[];
  /** 顾客在本次体验中主动补充的原话。 */
  customerNote: string;
  /** 当前草稿响应，尚未生成时为空。 */
  draft: ReviewDraftResponse | null;
  /** 顾客正在编辑或准备复制的文本。 */
  editableText: string;
  /** 是否已由顾客主动确认。 */
  confirmed: boolean;
  /** 是否已成功复制到剪贴板。 */
  copied: boolean;
  /** 当前步骤是否正在执行外部请求。 */
  busy: boolean;
  /** 可恢复的操作提示。 */
  notice: string | null;
  /** 不允许暴露底层细节的友好错误。 */
  error: string | null;
}

/** A1 状态机支持的动作。 */
export type A1FlowAction =
  | {
      /** 顾客完成星级选择。 */
      type: "SELECT_RATING";
      /** 选择的 1–5 星评分。 */
      rating: number;
    }
  | {
      /** 顾客选择或取消体验项目。 */
      type: "SELECT_ITEM";
      /** 项目稳定标识。 */
      itemId: string | null;
    }
  | {
      /** 顾客切换一个体验标签。 */
      type: "TOGGLE_TAG";
      /** 标签稳定标识。 */
      tagId: string;
    }
  | {
      /** 顾客填写可跳过的体验补充。 */
      type: "EDIT_NOTE";
      text: string;
    }
  | {
      /** 开始调用草稿生成接口。 */
      type: "GENERATE_START";
    }
  | {
      /** 草稿接口成功返回。 */
      type: "GENERATE_SUCCESS";
      /** 已通过服务端校验的草稿。 */
      draft: ReviewDraftResponse;
    }
  | {
      /** 草稿接口网络或客户端请求失败。 */
      type: "GENERATE_ERROR";
      /** 面向顾客的友好错误。 */
      message: string;
    }
  | {
      /** 顾客编辑草稿文本。 */
      type: "EDIT_TEXT";
      /** 编辑后的文本。 */
      text: string;
    }
  | {
      /** 顾客主动确认草稿。 */
      type: "CONFIRM";
    }
  | {
      /** 浏览器完成文本复制。 */
      type: "MARK_COPIED";
    }
  | {
      /** 浏览器无法完成复制，需要顾客手动选择。 */
      type: "COPY_FAILED";
      /** 面向顾客的处理提示。 */
      message: string;
    }
  | {
      /** 开始提交低分内部反馈。 */
      type: "PRIVATE_SUBMIT_START";
    }
  | {
      /** 低分内部反馈提交完成。 */
      type: "PRIVATE_SUBMIT_SUCCESS";
    }
  | {
      /** 低分内部反馈提交失败。 */
      type: "PRIVATE_SUBMIT_ERROR";
      /** 面向顾客的友好错误。 */
      message: string;
    }
  | {
      /** 回到第一步重新选择评分。 */
      type: "BACK_TO_RATING";
    }
  | {
      /** 重置为全新 A1 会话。 */
      type: "RESET";
    };

/** 创建一次新的 A1 前端状态。 */
export function createInitialA1FlowState(): A1FlowState {
  return {
    screen: A1_SCREEN.RATING,
    rating: null,
    itemId: null,
    selectedTagIds: [],
    customerNote: "",
    draft: null,
    editableText: "",
    confirmed: false,
    copied: false,
    busy: false,
    notice: null,
    error: null,
  };
}

/** 清空会随评分、项目或生成版本失效的草稿和标签状态。 */
function clearDraftState(state: A1FlowState): A1FlowState {
  return {
    ...state,
    selectedTagIds: [],
    draft: null,
    editableText: "",
    confirmed: false,
    copied: false,
    busy: false,
    notice: null,
    error: null,
  };
}

/** 根据用户操作计算下一份 A1 页面状态。 */
export function reduceA1Flow(
  state: A1FlowState,
  action: A1FlowAction,
): A1FlowState {
  switch (action.type) {
    case "SELECT_RATING": {
      const nextScreen =
        action.rating >= 3 ? A1_SCREEN.DETAILS : A1_SCREEN.PRIVATE_FEEDBACK;
      return {
        ...clearDraftState(state),
        screen: nextScreen,
        rating: action.rating,
        itemId: null,
        customerNote: "",
      };
    }
    case "SELECT_ITEM":
      return {
        ...clearDraftState(state),
        itemId: action.itemId,
      };
    case "TOGGLE_TAG": {
      const selected = state.selectedTagIds.includes(action.tagId);
      if (!selected && state.selectedTagIds.length >= 3) {
        return {
          ...state,
          notice: "最多选择 3 个体验标签。",
        };
      }
      return {
        ...state,
        selectedTagIds: selected
          ? state.selectedTagIds.filter(
              /** 移除顾客刚刚取消的标签。 */
              (tagId) => tagId !== action.tagId,
            )
          : [...state.selectedTagIds, action.tagId],
        notice: null,
        error: null,
      };
    }
    case "EDIT_NOTE":
      return {
        ...state,
        customerNote: truncateGraphemes(action.text, NOTE_MAX_LENGTH),
        error: null,
      };
    case "GENERATE_START":
      return {
        ...state,
        busy: true,
        notice: null,
        error: null,
      };
    case "GENERATE_SUCCESS":
      return {
        ...state,
        screen: A1_SCREEN.DRAFT,
        draft: action.draft,
        editableText: action.draft.text,
        confirmed: false,
        copied: false,
        busy: false,
        notice: null,
        error: null,
      };
    case "GENERATE_ERROR":
      return {
        ...state,
        busy: false,
        error: action.message,
      };
    case "EDIT_TEXT":
      return {
        ...state,
        editableText: truncateGraphemes(action.text, DRAFT_MAX_LENGTH),
        confirmed: false,
        copied: false,
        notice: null,
      };
    case "CONFIRM":
      if (!state.draft || state.editableText.trim().length === 0) {
        return {
          ...state,
          notice: "请先确认草稿内容不为空。",
        };
      }
      return {
        ...state,
        editableText: state.editableText.trim(),
        confirmed: true,
        notice: null,
        error: null,
      };
    case "MARK_COPIED":
      return state.confirmed
        ? {
            ...state,
            copied: true,
            notice: "文字已复制，可以继续前往评价平台。",
          }
        : state;
    case "COPY_FAILED":
      return {
        ...state,
        copied: false,
        notice: action.message,
      };
    case "PRIVATE_SUBMIT_START":
      return {
        ...state,
        busy: true,
        notice: null,
        error: null,
      };
    case "PRIVATE_SUBMIT_SUCCESS":
      return {
        ...state,
        screen: A1_SCREEN.SUBMITTED,
        busy: false,
        notice: null,
        error: null,
      };
    case "PRIVATE_SUBMIT_ERROR":
      return {
        ...state,
        busy: false,
        error: action.message,
      };
    case "BACK_TO_RATING":
      return createInitialA1FlowState();
    case "RESET":
      return createInitialA1FlowState();
  }
}
