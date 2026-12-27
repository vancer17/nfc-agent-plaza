/** B2 反馈队列回归。覆盖选择范围、版本化撤销、单条手改、人工登记、后台调度与门店偏好。 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EMPTY_B2_FACTS, EMPTY_B2_PREFERENCES, type B2Task, type B2Workspace as Data } from "@/domain/b2/schema";
import { B2Workspace } from "./workspace";

vi.mock("next/navigation", /** 隔离路由，列表按传入门店读取。 */ () => ({ useRouter: /** 本组不触发跨门店跳转。 */ () => ({ push: vi.fn() }) }));
const shop = { id: "store", name: "面馆", categoryLabel: "餐饮" };
const timestamp = "2026-06-01T05:30:00.000Z";
const base: B2Task = {
  id: "first", shopId: shop.id, title: "顾客反馈", mode: "feedback",
  review: { id: "visit1", shopId: shop.id, shopName: shop.name, sourceKind: "internal_feedback",
    sourceLabel: "内部反馈", text: "等了很久。", score: 2, submitted: timestamp, pointLabel: "靠窗", itemName: null },
  facts: EMPTY_B2_FACTS, draft: "让您久等了，抱歉。", draftVersion: 1, revision: 2,
  approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null, handlingStatus: "pending",
  handlingNote: "", analysis: null, questions: [], messages: [], run: null, runError: null, createdAt: timestamp, updatedAt: timestamp,
};
const flagged: B2Task = { ...base, id: "second", review: { ...base.review, id: "visit2", text: "扫码后扣了两次款。" } };
const { showModal, close } = HTMLDialogElement.prototype;

/** 数据按当前页截取，任务的审核资格仍由正式领域函数计算。 */
function list(tasks: B2Task[], fields: Partial<Data> = {}): Response {
  return Response.json({
    tasks, feedbacks: tasks.map(/** 本页反馈快照。 */ (task) => task.review), page: 1, total: tasks.length,
    pendingCount: tasks.length, historyCount: 0, shops: [shop], currentShop: shop, preferences: EMPTY_B2_PREFERENCES,
    ...fields,
  } satisfies Data);
}

/** 按顺序模拟真实请求返回，记录每次接口地址与提交数据。 */
function respond(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

/** 打开测试环境的原生弹窗。 */
beforeEach((): void => {
  HTMLDialogElement.prototype.showModal = /** 模拟原生模态框显示。 */ function (): void { this.open = true; };
  HTMLDialogElement.prototype.close = /** 模拟原生模态框关闭。 */ function (): void { this.open = false; };
});
/** 每例销毁独立的队列和当前抽屉。 */
afterEach((): void => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

/** 触发当前可见的按钮。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 敏感反馈和未就绪任务不参加批量操作，撤销只能使用成功回执的版本。 */
it("全选排除需核实反馈，刷新保留同版勾选，撤销使用审核后的新版本", async (): Promise<void> => {
  const approved = { ...base, revision: 3, decision: { kind: "adopt", at: timestamp, draftVersion: 1, draft: base.draft } };
  const api = respond(list([base, flagged]), list([base, flagged]), Response.json({ tasks: [approved] }),
    list([flagged]), Response.json({ tasks: [{ ...base, revision: 4 }] }), list([{ ...base, revision: 4 }, flagged]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("需核实款项");
  expect(screen.queryByLabelText("选择第 2 条反馈")).toBeNull();
  fireEvent.click(screen.getByLabelText("全选本页可批量处理的反馈"));
  click("刷新评价列表");
  await waitFor(/** 同版手动刷新允许继续审核。 */ (): void => {
    expect(screen.getByRole("button", { name: "全部采用 (1)" })).toBeEnabled();
  });
  click("全部采用 (1)");
  await screen.findByText("已采纳 1 条，未发送。");
  expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({
    action: "adopt", shopId: shop.id, scope: "batch", items: [{ id: base.id, revision: 2, draftVersion: 1 }],
  });
  await waitFor(/** 等待本页更新结束。 */ (): void => { expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled(); });
  click("撤销");
  await screen.findByText("已撤销本次操作。");
  expect(JSON.parse(String(api.mock.calls[4][1]?.body))).toMatchObject({ action: "reopen", items: [{ id: base.id, revision: 3 }] });
});

/** 手改后立即提交，审核必须等待最新正文落库。 */
it("需要单条审核时在抽屉编辑，提交手动保存的新版本", async (): Promise<void> => {
  const changed = { ...flagged, draft: "很抱歉，款项还需核实。", revision: 3, draftVersion: 2 };
  const api = respond(list([flagged]), Response.json({ task: flagged }), Response.json({ task: changed }),
    Response.json({ tasks: [{ ...changed, revision: 4 }] }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: "第 1 条反馈更多操作" }));
  const drawer = within(await screen.findByRole("dialog", { name: "反馈详情" }));
  fireEvent.change(drawer.getByLabelText("回复草稿"), { target: { value: changed.draft } });
  click("采用此条");
  await screen.findByText("已采纳 1 条，未发送。");
  expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toMatchObject({ action: "save_draft", draft: changed.draft });
  expect(JSON.parse(String(api.mock.calls[3][1]?.body))).toMatchObject({
    action: "adopt", scope: "single", items: [{ id: flagged.id, revision: 3, draftVersion: 2 }],
  });
});

/** 页面选择不跨页，查看真实回复记录时不提供撤销或修改历史正文的操作。 */
it("下一页取消勾选，实际回复只读并展示已登记时的正文", async (): Promise<void> => {
  const replied = { ...base, manuallyRepliedAt: timestamp, repliedDraft: "已使用的正文" };
  const api = respond(list([base], { total: 21 }), list([base], { page: 2, total: 21 }),
    list([replied], { pendingCount: 0, historyCount: 1 }), Response.json({ task: replied }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByLabelText("选择第 1 条反馈"));
  click("下一页");
  await screen.findByText("第 2 / 2 页");
  expect(api.mock.calls[1][0]).toContain("page=2");
  expect(screen.getByLabelText("选择第 1 条反馈")).not.toBeChecked();
  click("历史记录");
  await screen.findByText(replied.repliedDraft);
  click("第 1 条反馈更多操作");
  const drawer = within(await screen.findByRole("dialog", { name: "反馈详情" }));
  expect(drawer.getByText(replied.repliedDraft)).toBeVisible();
  expect(drawer.queryByLabelText("回复草稿")).toBeNull();
  expect(drawer.queryByText("移回待确认")).toBeNull();
});

/** 进入后台排队任务不会主动重复发送起草请求，停止后仍由商家决定下一步。 */
it("深链打开排队任务可以停止，未重复生成", async (): Promise<void> => {
  const pending = { ...base, draft: "", draftVersion: 0, automation: { attempts: 0, nextAt: 1 } };
  const api = respond(list([pending]), Response.json({ task: pending }),
    Response.json({ task: { ...pending, automation: null, revision: 3 } }));
  render(<B2Workspace shop={shop} shops={[shop]} initialFeedbackId={base.review.id} />);
  fireEvent.click(await screen.findByRole("button", { name: "停止" }));
  await screen.findByText("已停止本次生成，现有草稿已保留。");
  expect(api).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toMatchObject({ action: "cancel_run" });
});

/** 缺省设置沿用自动起草开启，商家可显式关闭。 */
it("保存门店偏好提交自动起草与现有版本", async (): Promise<void> => {
  const prefs = { ...EMPTY_B2_PREFERENCES, autoDraft: undefined, version: 3 };
  const api = respond(list([], { preferences: prefs }), Response.json({ preferences: { ...prefs, autoDraft: false } }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("暂无待确认的回复");
  click("门店回复偏好");
  const checkbox = screen.getByLabelText("自动起草回复");
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  click("保存回复偏好");
  await waitFor(/** 抽屉关闭后同步最新列表。 */ (): void => { expect(api).toHaveBeenCalledTimes(3); });
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toMatchObject({ autoDraft: false, version: 3, shopId: shop.id });
});
