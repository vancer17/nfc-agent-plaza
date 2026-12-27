/** 顾客反馈的回复入口应随真实任务状态变化，保留同一反馈深链。 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { B2Status } from "@/domain/b2/schema";
import type { StoreFeedback } from "@/server/shops/activity";
import { FeedbackRecords } from "./feedback-records";

vi.mock("next/navigation", /** 只模拟页面刷新能力。 */ () => ({
  useRouter: /** 测试中的状态由服务端投影属性替换。 */ () => ({ refresh: vi.fn() }),
}));

const row: StoreFeedback & { displayTime: string } = {
  feedbackId: "feedback-a", shopId: "shop-a", shopName: "面馆", pointLabel: "前台", score: 2,
  submitted: "2026-06-01T00:00:00Z", displayTime: "06-01", text: "等了很久。", itemId: null, itemName: null, facts: [], tagIds: [],
};

const { showModal, close } = HTMLDialogElement.prototype;
afterEach(/** 还原测试中的对话框接口。 */ (): void => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
});

it.each<[B2Status | undefined, string]>([
  [undefined, "起草回复"], ["pending", "起草回复"], ["queued", "查看进度"], ["running", "查看进度"],
  ["failed", "重试起草"], ["ready", "确认回复"], ["adopted", "查看回复"], ["skipped", "查看回复"], ["replied", "查看回复"],
])("任务状态 %s 展示 %s，全部星级均提供回复入口", /** 只对已提交的真实反馈开放。 */ (replyStatus, label): void => {
  render(<FeedbackRecords feedbacks={[{ ...row, replyStatus }, { ...row, feedbackId: "other", score: 4 }]} />);
  expect(screen.getAllByRole("link")).toHaveLength(2);
  expect(screen.getAllByRole("link", { name: label })[0]).toHaveAttribute("href", "/agents/review-reply?shop=shop-a&feedback=feedback-a");
});

it("生成完成后已打开的详情与列表使用一致的回复入口", /** 刷新进度不关闭抽屉。 */ (): void => {
  HTMLDialogElement.prototype.showModal = /** 模拟原生打开。 */ function (this: HTMLDialogElement): void {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = /** 模拟原生关闭。 */ function (this: HTMLDialogElement): void {
    this.open = false;
  };
  const view = render(<FeedbackRecords feedbacks={[{ ...row, replyStatus: "running" }]} />);
  fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
  const details = within(screen.getByRole("dialog", { name: "反馈详情" }));
  expect(details.getByRole("link", { name: "查看进度" })).toBeVisible();
  view.rerender(<FeedbackRecords feedbacks={[{ ...row, replyStatus: "ready" }]} />);
  expect(details.getByRole("link", { name: "确认回复" })).toBeVisible();
});
