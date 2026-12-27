/**
 * A1 状态机单元测试。
 *
 * 验证统一评分流程、标签上限以及反馈编辑与提交。
 */
import { describe, expect, it } from "vitest";
import {
  A1_SCREEN,
  canReopenDraft,
  createInitialA1FlowState,
  reduceA1Flow,
  type A1FlowState,
} from "./flow-state";

describe("A1 流程状态机" /** 验证顾客评分和草稿确认的关键转换。 */, () => {
  it.each([1, 2, 3, 4, 5])("%i 星都可填写原话和选择项目", (rating) => {
    const state = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating });
    expect(state.screen).toBe(A1_SCREEN.DETAILS);
    expect(state.rating).toBe(rating);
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

  it("同一体验更换项目和评分保留原话，重置时清空", () => {
    const details = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating: 4 });
    const noted = reduceA1Flow(details, { type: "EDIT_NOTE", text: "配菜吃起来脆脆的。" });
    const selected = reduceA1Flow(noted, { type: "SELECT_ITEM", itemId: "beef_noodle" });
    expect(selected.customerNote).toBe(noted.customerNote);
    expect(reduceA1Flow(selected, { type: "BACK_TO_RATING" }).customerNote).toBe(noted.customerNote);
    expect(reduceA1Flow(selected, { type: "RESET" }).customerNote).toBe("");
    expect(reduceA1Flow(selected, { type: "SELECT_RATING", rating: 2 }).customerNote).toBe(noted.customerNote);
  });

  it("保留原话的 2000 个完整字素，整理稿上限为 200", () => {
    const family = "👨‍👩‍👧‍👦";
    const expected = "面".repeat(199) + family;
    const state = createInitialA1FlowState();
    const original = "面".repeat(1999) + family;
    expect(reduceA1Flow(state, { type: "EDIT_NOTE", text: original + "呀" }).customerNote).toBe(original);
    expect(reduceA1Flow(state, { type: "EDIT_TEXT", text: expected + "呀" }).editableText).toBe(expected);
  });

  it("无标签的原话不需要先生成草稿才能提交", () => {
    const rated = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating: 1 });
    const original = reduceA1Flow(rated, { type: "EDIT_NOTE", text: " 等位太久 " });
    expect(reduceA1Flow(original, { type: "CONFIRM" })).toMatchObject({
      screen: A1_SCREEN.SUBMITTED, editableText: "等位太久", draft: null,
    });
  });

  it("流式片段不写入可编辑稿，取消和失败后仍能用原话重试", () => {
    const rated = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating: 2 });
    const original = reduceA1Flow(rated, { type: "EDIT_NOTE", text: "等了快半小时" });
    const started = reduceA1Flow(original, { type: "GENERATE_START" });
    const preview = reduceA1Flow(started, { type: "PREVIEW_DRAFT", text: "等了快" });
    expect(preview).toMatchObject({ busy: true, preview: "等了快", draft: null, editableText: "" });
    expect(reduceA1Flow(preview, { type: "CONFIRM" })).toBe(preview);
    expect(reduceA1Flow(preview, { type: "GENERATE_ERROR", message: "请重试" })).toEqual({
      ...original, error: "请重试",
    });
    const cancelled = reduceA1Flow(preview, { type: "CANCEL_GENERATION" });
    expect(cancelled).toEqual(original);
    expect(reduceA1Flow(cancelled, { type: "PREVIEW_DRAFT", text: "迟到的片段" })).toBe(cancelled);
  });

  it("补充原话保留已选感受，改变照片、评分、标签或项目后清除旧候选", () => {
    const selected = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating: 3 });
    const generating = reduceA1Flow(selected, { type: "GENERATE_START" });
    const suggestionSet = { kind: "review_suggestions" as const, requestId: crypto.randomUUID(), suggestions: ["太长", "太短"] };
    const suggested = reduceA1Flow(generating, { type: "SUGGEST_EXPERIENCE", suggestionSet });
    expect(suggested).toEqual({ ...selected, suggestionSet });
    expect(reduceA1Flow(suggested, { type: "CHANGE_PHOTO" }).suggestionSet).toBeNull();
    expect(reduceA1Flow(suggested, { type: "SELECT_RATING", rating: 5 }).suggestionSet).toBeNull();
    const chosen = reduceA1Flow(suggested, { type: "TOGGLE_DETAIL", value: "太短" });
    expect(chosen.customerNote).toBe("");
    expect(reduceA1Flow(chosen, { type: "EDIT_NOTE", text: "方便打理" })).toMatchObject({
      selectedDetails: ["太短"], customerNote: "方便打理", suggestionSet,
    });
    expect(reduceA1Flow(chosen, { type: "TOGGLE_TAG", tagId: "a" }).selectedDetails).toEqual([]);
    expect(reduceA1Flow(chosen, { type: "SELECT_ITEM", itemId: "a" }).selectedDetails).toEqual([]);
  });

  it("多选可随时撤销，取消或请求失败均能重试，撤销变动可重新核对手改稿", () => {
    const suggestionSet = {
      kind: "review_suggestions" as const, requestId: crypto.randomUUID(),
      suggestions: ["太长", "太短", "店里很干净"],
    };
    const toggle = (state: A1FlowState, value: string) => reduceA1Flow(state, { type: "TOGGLE_DETAIL", value });
    const initial = reduceA1Flow(createInitialA1FlowState(), { type: "SELECT_RATING", rating: 4 });
    const offered = reduceA1Flow(initial, { type: "SUGGEST_EXPERIENCE", suggestionSet });
    const selected = toggle(toggle(offered, "店里很干净"), "太短");
    expect(selected.selectedDetails).toEqual(["店里很干净", "太短"]);
    expect(toggle(selected, "无关选项")).toBe(selected);
    const busy = reduceA1Flow(selected, { type: "GENERATE_START" });
    expect(toggle(busy, "太短")).toBe(busy);
    expect(reduceA1Flow(busy, { type: "CANCEL_GENERATION" })).toEqual(selected);
    expect(reduceA1Flow(busy, { type: "GENERATE_ERROR", message: "超时" }).selectedDetails).toEqual(selected.selectedDetails);
    const draft = reduceA1Flow(busy, { type: "GENERATE_SUCCESS", draft: {
      kind: "review_draft", requestId: crypto.randomUUID(), style: "natural", fallback: false,
      sourceItemId: null, sourceTagIds: [], text: "店里干净，剪得有点短。",
    } });
    const edited = reduceA1Flow(draft, { type: "EDIT_TEXT", text: "店里很干净，头发剪短了。" });
    const back = reduceA1Flow(edited, { type: "BACK_TO_DETAILS" });
    expect(canReopenDraft(back)).toBe(true);
    const changed = toggle(back, "太长");
    expect(reduceA1Flow(changed, { type: "OPEN_DRAFT" })).toBe(changed);
    expect(reduceA1Flow(changed, { type: "UNDO_DETAIL_CHANGES" })).toEqual(back);
    const same = toggle(toggle(back, "店里很干净"), "店里很干净");
    expect(reduceA1Flow(same, { type: "OPEN_DRAFT" })).toMatchObject({
      screen: A1_SCREEN.DRAFT, editableText: edited.editableText,
    });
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

  it("缺少原话和草稿时不能进入送达页", /** 拦截无效的确认操作。 */ (): void => {
    const state = reduceA1Flow(createInitialA1FlowState(), { type: "CONFIRM" });
    expect(state.screen).toBe(A1_SCREEN.RATING);
    expect(state.notice).toContain("不为空");
  });
});
