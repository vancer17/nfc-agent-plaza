/**
 * A1 顾客体验流程状态域。
 *
 * 本文件只负责评分、项目选择、标签选择、原话提交和整理稿确认的纯状态转换，
 * 不访问网络、浏览器存储或 React 组件内部状态。
 */
import { DRAFT_MAX_LENGTH, NOTE_MAX_LENGTH, truncateGraphemes } from "./draft-text";
import type { ReviewDraftResponse, ReviewSuggestions } from "./schema";

/** A1 顾客页面当前所处的业务阶段。 */
export const A1_SCREEN = {
  /** 同页填写素材，顾客尚未评分。 */
  RATING: "rating",
  /** 已选择评分，沿用原统计口径。 */
  DETAILS: "details",
  /** 查看、编辑并决定评价去向。 */
  DRAFT: "draft",
  /** 商家收到反馈后的成功状态。 */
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
  /** 顾客正在编辑或已确认发送的反馈。 */
  editableText: string;
  /** 暂时预览生成中文字。通过完整响应校验后才允许使用。 */
  preview: string;
  /** 素材不够时模型建议的可选体验，未经点选不送入下次请求。 */
  suggestionSet: Pick<ReviewSuggestions, "suggestions"> | null;
  /** 勾选只修改素材，成功成稿后再记录本版采用了哪些感受。 */
  selectedDetails: string[];
  appliedDetails: string[];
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
      retainedTagIds?: string[];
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
      type: "CHANGE_PHOTO" | "CANCEL_GENERATION";
    }
  | {
      type: "PREVIEW_DRAFT";
      text: string;
    }
  | {
      type: "SUGGEST_EXPERIENCE";
      suggestionSet: ReviewSuggestions;
    }
  | { type: "TOGGLE_DETAIL"; value: string }
  | { type: "UNDO_DETAIL_CHANGES" }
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
      /** 顾客主动确认，且服务端已保存反馈。 */
      type: "CONFIRM";
    }
  | {
      /** 在原话与整理稿之间切换，保留两份独立的文字。 */
      type: "BACK_TO_DETAILS" | "OPEN_DRAFT";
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
    preview: "",
    suggestionSet: null,
    selectedDetails: [],
    appliedDetails: [],
    busy: false,
    notice: null,
    error: null,
  };
}

/** 原始素材改变后，旧整理稿失效；两个输入框始终互相独立。 */
function clearDraftState(state: A1FlowState): A1FlowState {
  return {
    ...state,
    draft: null,
    editableText: "",
    preview: "",
    suggestionSet: null,
    selectedDetails: [],
    appliedDetails: [],
    busy: false,
    notice: null,
    error: null,
  };
}

/** 取消再选回同一组素材时，可以继续核对之前手改过的草稿。 */
export function canReopenDraft({ draft, appliedDetails, selectedDetails }: A1FlowState): boolean {
  return Boolean(draft) && selectedDetails.length === appliedDetails.length &&
    selectedDetails.every(value => appliedDetails.includes(value));
}

/** 根据用户操作计算下一份 A1 页面状态。 */
export function reduceA1Flow(
  state: A1FlowState,
  action: A1FlowAction,
): A1FlowState {
  switch (action.type) {
    case "SELECT_RATING":
      return {
        ...(state.rating === action.rating ? state : clearDraftState(state)),
        screen: A1_SCREEN.DETAILS,
        rating: action.rating,
      };
    case "SELECT_ITEM":
      return {
        ...clearDraftState(state),
        itemId: action.itemId,
        selectedTagIds: action.retainedTagIds ?? [],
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
        ...clearDraftState(state),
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
        ...clearDraftState(state),
        // 原话与点选可以一起使用。换图、项目、评分或话题则重新取得候选。
        suggestionSet: state.suggestionSet,
        selectedDetails: state.selectedDetails,
        customerNote: truncateGraphemes(action.text, NOTE_MAX_LENGTH),
        error: null,
      };
    case "CHANGE_PHOTO":
      return clearDraftState(state);
    case "CANCEL_GENERATION":
      return { ...state, busy: false, preview: "", error: null };
    case "PREVIEW_DRAFT":
      return state.busy ? { ...state, preview: action.text } : state;
    case "SUGGEST_EXPERIENCE":
      return { ...state, busy: false, preview: "", suggestionSet: action.suggestionSet, selectedDetails: [] };
    case "TOGGLE_DETAIL": {
      const { selectedDetails, suggestionSet } = state;
      if (state.busy || !suggestionSet?.suggestions.includes(action.value)) return state;
      const next = selectedDetails.includes(action.value)
        ? selectedDetails.filter(value => value !== action.value)
        : [...selectedDetails, action.value];
      return { ...state, selectedDetails: next, error: null };
    }
    case "UNDO_DETAIL_CHANGES":
      return { ...state, selectedDetails: state.appliedDetails, error: null };
    case "GENERATE_START":
      return {
        ...state,
        busy: true,
        preview: "",
        notice: null,
        error: null,
      };
    case "GENERATE_SUCCESS":
      return {
        ...state,
        screen: A1_SCREEN.DRAFT,
        draft: action.draft,
        editableText: action.draft.text,
        preview: "",
        suggestionSet: !state.selectedDetails.length && action.draft.suggestions?.length
          ? { suggestions: action.draft.suggestions }
          : state.suggestionSet,
        appliedDetails: state.selectedDetails,
        busy: false,
        notice: null,
        error: null,
      };
    case "GENERATE_ERROR":
      return {
        ...state,
        busy: false,
        error: action.message,
        preview: "",
      };
    case "EDIT_TEXT":
      return {
        ...state,
        editableText: truncateGraphemes(action.text, DRAFT_MAX_LENGTH),
        error: null,
        notice: null,
      };
    case "CONFIRM": {
      if (state.busy) return state;
      const text = (state.screen === A1_SCREEN.DRAFT ? state.editableText : state.customerNote).trim();
      if (!state.rating || !text) return { ...state, notice: "请先确认反馈内容不为空。" };
      return {
        ...state,
        screen: A1_SCREEN.SUBMITTED,
        editableText: text,
        notice: null,
        error: null,
      };
    }
    case "BACK_TO_DETAILS":
      return { ...state, screen: A1_SCREEN.DETAILS, notice: null, error: null };
    case "OPEN_DRAFT":
      return canReopenDraft(state) ? { ...state, screen: A1_SCREEN.DRAFT, notice: null, error: null } : state;
    case "BACK_TO_RATING":
      return { ...state, screen: A1_SCREEN.RATING, notice: null, error: null };
    case "RESET":
      return createInitialA1FlowState();
  }
}
