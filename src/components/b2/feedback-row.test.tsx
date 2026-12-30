/** 评价行只展示原评及状态。批量模式额外核对当前版本，复制和采用仅从详情发起。 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_B2_FACTS, type B2Task } from "@/domain/b2/schema";
import { FeedbackRow } from "./feedback-row";

const time = "2026-12-27T07:30:00.000Z";
const task: B2Task = {
  id: "reply", shopId: "shop", title: "排队体验", mode: "feedback",
  review: { id: "visit", shopId: "shop", shopName: "测试门店", sourceKind: "internal_feedback",
    sourceLabel: "店内反馈", text: "希望告知预计等候时间。", score: 5, submitted: time, pointLabel: "前台", itemName: null },
  facts: EMPTY_B2_FACTS, draft: "谢谢您提的建议。\n抱歉让您久等了。", draftVersion: 2, revision: 5,
  generatedDraft: { revision: 5, draftVersion: 2, fields: [] },
  approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null, handlingStatus: "pending",
  handlingNote: "", analysis: null, questions: [], messages: [], run: null, runError: null, createdAt: time, updatedAt: time,
};
const adopted: B2Task = {
  ...task, decision: { kind: "adopt", draft: task.draft, at: time, draftVersion: task.draftVersion },
};

/** 每次创建独立回调，避免上一次操作的调用记录影响断言。 */
function props() {
  return { review: task.review, index: 0, current: false, batchMode: false, selected: false, disabled: false,
    onToggle: vi.fn(), onOpen: vi.fn() };
}
afterEach(cleanup);

/** 列表不再重复提供正文编辑器的操作。 */
it("整行打开评价，不复制、不采用，批量模式才显示完整稿", (): void => {
  const row = props();
  const view = render(<FeedbackRow {...row} task={task} />);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByRole("button")).toHaveTextContent(task.review.text);
  expect(screen.getByRole("button")).not.toHaveTextContent("谢谢您");
  fireEvent.click(screen.getByRole("button"));
  expect(row.onOpen).toHaveBeenCalledOnce();
  expect(row.onToggle).not.toHaveBeenCalled();
  view.rerender(<FeedbackRow {...row} task={task} batchMode current />);
  expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("谢谢您提的建议。 抱歉让您久等了。");
  fireEvent.click(screen.getByRole("checkbox"));
  expect(row.onToggle).toHaveBeenCalledOnce();
  expect(row.onOpen).toHaveBeenCalledOnce();
});

/** 缺少生成依据或服务端稿件版本已改变，均需重新逐条核对。 */
it("旧稿和过期版本都不能沿用勾选", (): void => {
  const row = { ...props(), batchMode: true, selected: true };
  const view = render(<FeedbackRow {...row} task={{ ...task, generatedDraft: undefined }} />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(screen.getByRole("checkbox")).toHaveAccessibleDescription("逐条处理");
  view.rerender(<FeedbackRow {...row} task={{ ...task, revision: 6 }} />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
});

/** 无稿和已起草的敏感评价都不能批量处理，已采用后核实提示仍保留。 */
it("五星款项投诉在起草前后和采用后均可识别，处理完后显示已解决", (): void => {
  const review = { ...task.review, text: "扫码后扣了两次款。" };
  const row = { ...props(), review, batchMode: true };
  const view = render(<FeedbackRow {...row} />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  expect(screen.getByRole("checkbox")).toHaveAccessibleDescription("需核实款项");
  expect(screen.getByRole("img", { name: "5 星" })).toBeVisible();
  view.rerender(<FeedbackRow {...row} task={{ ...task, review }} />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  view.rerender(<FeedbackRow {...row} batchMode={false} task={{ ...adopted, review }} />);
  expect(screen.getByText("已采用")).toBeVisible();
  expect(screen.getByText("需核实款项")).toBeVisible();
  view.rerender(<FeedbackRow {...row} batchMode={false} task={{ ...adopted, review, handlingStatus: "resolved" }} />);
  expect(screen.getByText("已解决")).toBeVisible();
  expect(screen.queryByText("需核实款项")).toBeNull();
});

/** 原评与回复是两个独立字段，不能跨边界拼接。 */
it("原评与回复之间的字不能拼成风险词", (): void => {
  const review = { ...task.review, text: "猜猜我能退" };
  render(<FeedbackRow {...props()} batchMode review={review} task={{ ...task, review, draft: "款式很多，谢谢到店。" }} />);
  expect(screen.getByRole("checkbox")).toBeEnabled();
});

/** 历史列表不暴露任何猜测出的实发正文，也不提供行内复制。 */
it("区分采用与已回复记录，保留单一历史详情入口", (): void => {
  const row = props();
  const view = render(<FeedbackRow {...row} task={adopted} />);
  expect(screen.getByRole("button")).toHaveTextContent("已采用");
  view.rerender(<FeedbackRow {...row} task={{ ...adopted, manuallyRepliedAt: time }} />);
  expect(screen.getByRole("button")).toHaveTextContent("已回复");
  expect(screen.getByRole("button")).not.toHaveTextContent("谢谢您");
  expect(screen.queryByRole("button", { name: /复制|移回/u })).toBeNull();
});

/** 仅日期、精确时间和回退导入时间不可混淆。 */
it("导入记录在列表里不补午夜，缺时间标注导入", (): void => {
  const row = props();
  const view = render(<FeedbackRow {...row} review={{ ...task.review, submitted: "2026-11-18", importedAt: time }} />);
  expect(screen.getByText("2026-11-18（仅有日期）")).toBeVisible();
  expect(screen.queryByText(/00:00/u)).toBeNull();
  view.rerender(<FeedbackRow {...row} review={{ ...task.review, submitted: null, importedAt: time }} />);
  expect(screen.getByText(/15:30 导入/u)).toBeVisible();
  view.rerender(<FeedbackRow {...row} />);
  expect(screen.getByText(/15:30$/u)).toBeVisible();
});
