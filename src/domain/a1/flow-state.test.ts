/**
 * A1 状态机单元测试。
 *
 * 验证评分分流、标签上限以及反馈编辑与提交。
 */
import { describe, expect, it } from "vitest";
import {
  A1_SCREEN,
  createInitialA1FlowState,
  reduceA1Flow,
  type A1FlowState,
} from "./flow-state";

describe("A1 流程状态机" /** 验证顾客评分和草稿确认的关键转换。 */, () => {
  it("将 1–2 星直接路由到内部反馈" /** 验证低分不进入 AI 整理步骤。 */, () => {
    const state = reduceA1Flow(createInitialA1FlowState(), {
      type: "SELECT_RATING",
      rating: 2,
    });
    expect(state.screen).toBe(A1_SCREEN.PRIVATE_FEEDBACK);
    expect(state.rating).toBe(2);
  });

  it("将 3–5 星路由到项目与标签步骤" /** 验证高分进入结构化事实选择。 */, () => {
    const state = reduceA1Flow(createInitialA1FlowState(), {
      type: "SELECT_RATING",
      rating: 4,
    });
    expect(state.screen).toBe(A1_SCREEN.DETAILS);
  });

  it("最多允许选择三个标签" /** 验证第四个标签会被状态机拒绝。 */, () => {
    let state: A1FlowState = {
      ...createInitialA1FlowState(),
      screen: A1_SCREEN.DETAILS,
      rating: 4,
    };
    for (const tagId of ["a", "b", "c"]) {
      state = reduceA1Flow(state, { type: "TOGGLE_TAG", tagId });
    }
    state = reduceA1Flow(state, { type: "TOGGLE_TAG", tagId: "d" });
    expect(state.selectedTagIds).toEqual(["a", "b", "c"]);
    expect(state.notice).toContain("最多选择 3 个");
  });

  it("同一次体验可先补充原话再选项目，重新评分或开始新体验会清空原话", () => {
    const details = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating: 4 });
    const noted = reduceA1Flow(details, { type: "EDIT_NOTE", text: "配菜吃起来脆脆的。" });
    const selected = reduceA1Flow(noted, { type: "SELECT_ITEM", itemId: "beef_noodle" });
    expect(selected.customerNote).toBe(noted.customerNote);
    expect(reduceA1Flow(selected, { type: "BACK_TO_RATING" }).customerNote).toBe("");
    expect(reduceA1Flow(selected, { type: "RESET" }).customerNote).toBe("");
    expect(reduceA1Flow(selected, { type: "SELECT_RATING", rating: 2 }).customerNote).toBe("");
  });

  it("粘贴长原话和编辑长草稿时，都保留前 200 个完整字素", () => {
    const family = "👨‍👩‍👧‍👦";
    const expected = "面".repeat(199) + family;
    const state = createInitialA1FlowState();
    expect(reduceA1Flow(state, { type: "EDIT_NOTE", text: expected + "呀" }).customerNote).toBe(expected);
    expect(reduceA1Flow(state, { type: "EDIT_TEXT", text: expected + "呀" }).editableText).toBe(expected);
  });

  it("编辑反馈后仍需确认，提交成功才展示最终文字", /** 保留顾客最后修改的版本。 */ (): void => {
    const initial = {
      ...createInitialA1FlowState(),
      screen: A1_SCREEN.DRAFT,
      rating: 4,
      draft: {
        kind: "review_draft" as const,
        requestId: crypto.randomUUID(),
        text: "面条筋道。",
        fallback: false,
        sourceItemId: "beef_noodle",
        sourceTagIds: ["restaurant_noodle_texture"],
        style: "natural" as const,
      },
      editableText: "面条筋道。",
    };
    const edited = reduceA1Flow(initial, {
      type: "EDIT_TEXT",
      text: " 面条筋道，分量也够。 ",
    });
    expect(edited.screen).toBe(A1_SCREEN.DRAFT);
    const confirmed = reduceA1Flow(edited, { type: "CONFIRM" });
    expect(confirmed.screen).toBe(A1_SCREEN.SUBMITTED);
    expect(confirmed.editableText).toBe("面条筋道，分量也够。");
    expect(reduceA1Flow(confirmed, { type: "RESET" })).toEqual(createInitialA1FlowState());
  });

  it("缺少草稿时不能进入送达页", /** 拦截无效的确认操作。 */ (): void => {
    const state = reduceA1Flow(createInitialA1FlowState(), { type: "CONFIRM" });
    expect(state.screen).toBe(A1_SCREEN.RATING);
    expect(state.notice).toContain("不为空");
  });
});
