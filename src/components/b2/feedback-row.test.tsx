/** B2 行内操作以当前完整正文为准，批量选择、处理决定和实际回复相互独立。 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_B2_FACTS, type B2Task } from "@/domain/b2/schema";
import { FeedbackRow } from "./feedback-row";

const time = "2026-12-27T07:30:00.000Z";
const task: B2Task = {
  id: "reply", shopId: "shop", title: "排队体验", mode: "feedback",
  review: { id: "visit", shopId: "shop", shopName: "测试门店", sourceKind: "internal_feedback",
    sourceLabel: "店内反馈", text: "希望告知预计等候时间。", score: 5, submitted: time, pointLabel: "前台", itemName: null },
  facts: EMPTY_B2_FACTS, draft: "谢谢您提的建议。\n抱歉让您久等了。", draftVersion: 2, revision: 5,
  reviewedDraft: { revision: 5, draftVersion: 2, fields: [] },
  approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null, handlingStatus: "pending",
  handlingNote: "", analysis: null, questions: [], messages: [], run: null, runError: null, createdAt: time, updatedAt: time,
};
const adopted: B2Task = {
  ...task, decision: { kind: "adopt", draft: task.draft, at: time, draftVersion: task.draftVersion },
};

/** 每次创建独立回调，避免上一次操作的调用记录影响断言。 */
function props() {
  return { review: task.review, index: 0, history: false, batchMode: false, selected: false, disabled: false,
    onDecision: vi.fn(), onToggle: vi.fn(), onOpen: vi.fn(), onDraft: vi.fn(), onCopied: vi.fn() };
}
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

it("普通稿默认无复选框，采用和跳过都不打断列表，只有编辑进入详情", () => {
  const row = props();
  const view = render(<FeedbackRow {...row} task={task} />);
  expect(screen.getByRole("article").textContent).toContain(task.draft);
  expect(screen.queryByRole("checkbox")).toBeNull();
  click("采用");
  click("无需回复");
  expect(row.onDecision.mock.calls).toEqual([["adopt"], ["skip"]]);
  expect(row.onOpen).not.toHaveBeenCalled();
  click("编辑");
  expect(row.onOpen).toHaveBeenCalledTimes(1);
  view.rerender(<FeedbackRow {...row} task={task} batchMode />);
  expect(screen.queryByRole("button")).toBeNull();
  fireEvent.click(screen.getByLabelText("选择第 1 条反馈"));
  expect(row.onToggle).toHaveBeenCalledTimes(1);
});

it("缺审校记录的旧稿可行内处理，批量模式禁选并说明原因",
  /** 同一稿件从行内切入批量时，即使残留旧勾选也不会显示为可操作项。 */
  (): void => {
    const row = props();
    const legacy = { ...task, reviewedDraft: undefined };
    const view = render(<FeedbackRow {...row} task={legacy} />);
    expect(screen.getByText("当前稿未审校，请逐条处理")).toBeVisible();
    expect(screen.queryByText("去核实")).toBeNull();
    click("采用");
    click("无需回复");
    click("编辑");
    expect(row.onDecision.mock.calls).toEqual([["adopt"], ["skip"]]);
    expect(row.onOpen).toHaveBeenCalledTimes(1);
    expect(row.onDraft).not.toHaveBeenCalled();
    view.rerender(<FeedbackRow {...row} task={legacy} batchMode selected />);
    const checkbox = screen.getByRole("checkbox");
    expect(checkbox).toBeDisabled();
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription("当前稿未审校，请逐条处理");
    // 旧写入者保留了原有审校字段，只要任务版本或正文版本已变，就不能恢复批量权限。
    for (const stale of [{ ...task, revision: 6 }, { ...task, draftVersion: 3 }]) {
      view.rerender(<FeedbackRow {...row} task={stale} batchMode />);
      expect(screen.getByRole("checkbox")).toBeDisabled();
    }
  },
);

it("没有任务时可以手写或请求起草，改写失败则保留旧稿并逐条核对", () => {
  const row = props();
  const view = render(<FeedbackRow {...row} />);
  click("手写回复");
  expect(row.onOpen).toHaveBeenCalledTimes(1);
  expect(row.onDraft).not.toHaveBeenCalled();
  click("起草回复");
  view.rerender(<FeedbackRow {...row} task={{ ...task, draft: "", draftVersion: 0, reviewedDraft: null, runError: "失败" }} />);
  click("重新起草");
  expect(row.onDraft).toHaveBeenCalledTimes(2);
  const failed = { ...task, runError: "失败" };
  view.rerender(<FeedbackRow {...row} task={failed} />);
  expect(screen.getByRole("article").textContent).toContain(task.draft);
  expect(screen.queryByRole("button", { name: "采用" })).toBeNull();
  click("查看并重试");
  view.rerender(<FeedbackRow {...row} task={failed} batchMode />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  expect(screen.getByRole("checkbox")).toHaveAccessibleDescription("改写失败，请单独重试");
});

it("无稿和已起草的敏感评价都要求先核实，批量模式解释禁用原因", () => {
  const row = props();
  const review = { ...task.review, text: "我被扣了两次款。" };
  const view = render(<FeedbackRow {...row} review={review} />);
  click("去核实");
  view.rerender(<FeedbackRow {...row} review={review} task={{ ...task, review }} />);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  click("去核实");
  expect(row.onOpen).toHaveBeenCalledTimes(2);
  expect(row.onDecision).not.toHaveBeenCalled();
  view.rerender(<FeedbackRow {...row} review={review} task={{ ...task, review }} batchMode />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  expect(screen.getByRole("checkbox")).toHaveAccessibleDescription("需核实款项");
});

it("原评与回复之间的字不能拼成风险词",
  /** 评价以“吃”结尾，回复以“出”开头，普通稿仍允许批量勾选。 */
  (): void => {
    const review = { ...task.review, text: "很好吃" };
    const reply = { ...task, review, draft: "出餐速度我们还会继续改进。" };
    render(<FeedbackRow {...props()} review={review} task={reply} batchMode />);
    expect(screen.getByRole("checkbox")).toBeEnabled();
  },
);

it("历史采用行复制快照并仅登记对应草稿版本，已人工回复行不能移回待处理", async () => {
  const row = props();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const copied = { ...adopted, copiedAt: time, copiedDraftVersion: 2 };
  const api = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ task: copied }));
  vi.stubGlobal("fetch", api);
  const view = render(<FeedbackRow {...row} task={adopted} history />);
  click("复制回复");
  await waitFor(() => expect(row.onCopied).toHaveBeenCalledWith(copied));
  expect(writeText).toHaveBeenCalledWith(task.draft);
  expect(JSON.parse(String(api.mock.calls[0][1]?.body))).toEqual({ action: "copied", revision: 5, draftVersion: 2 });
  expect(row.onDecision).not.toHaveBeenCalled();
  click("移回待处理");
  expect(row.onDecision).toHaveBeenCalledWith("reopen");
  view.rerender(<FeedbackRow {...row} history task={{ ...adopted, repliedDraft: "已回复内容", manuallyRepliedAt: time }} />);
  expect(screen.getByText("已回复内容")).toBeVisible();
  expect(screen.queryByRole("button", { name: "移回待处理" })).toBeNull();
  click("查看详情");
  expect(row.onOpen).toHaveBeenCalledTimes(1);
});

it("已人工回复但快照丢失时，历史行不会改用采用稿或后来的编辑稿",
  /** 保留回复状态和详情入口，不能提供无依据的正文或复制操作。 */
  (): void => {
    const record = { ...adopted, manuallyRepliedAt: time, repliedDraftVersion: 1, repliedDraft: "", draft: "之后另写的稿。" };
    render(<FeedbackRow {...props()} task={record} history />);
    expect(screen.getByText("已人工回复")).toBeVisible();
    expect(screen.getByRole("article")).not.toHaveTextContent(record.draft);
    expect(screen.getByRole("article")).not.toHaveTextContent("谢谢您提的建议");
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
  });

it("剪贴板不可用时可手动复制，不登记复制成功", async () => {
  const row = props();
  const api = vi.fn();
  vi.stubGlobal("fetch", api);
  vi.stubGlobal("isSecureContext", false);
  render(<FeedbackRow {...row} task={adopted} history />);
  click("复制回复");
  expect(await screen.findByText("请选中回复正文手动复制。")).toBeVisible();
  expect(api).not.toHaveBeenCalled();
  expect(row.onCopied).not.toHaveBeenCalled();
});
