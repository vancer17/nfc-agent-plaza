/** B2 反馈队列回归。覆盖选择范围、版本化撤销、单条手改、人工登记、后台调度与门店偏好。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { B2_PAGE_SIZE, EMPTY_B2_FACTS, EMPTY_B2_PREFERENCES, type B2Review, type B2Task, type B2Workspace as Data } from "@/domain/b2/schema";
import { B2Workspace } from "./workspace";

vi.mock("next/navigation", /** 隔离路由，列表按传入门店读取。 */ () => ({ useRouter: /** 本组不触发跨门店跳转。 */ () => ({ push: vi.fn() }) }));
const shop = { id: "store", name: "面馆", categoryLabel: "餐饮" };
const timestamp = "2026-06-01T05:30:00.000Z";

/** 模拟未查询公开配置的审校回执，任务和稿件版本均与本次返回的正文对应。 */
function reviewedVersion(revision: number, draftVersion: number): Pick<B2Task, "revision" | "draftVersion" | "reviewedDraft"> {
  return { revision, draftVersion, reviewedDraft: { revision, draftVersion, fields: [] } };
}

const base: B2Task = {
  id: "first", shopId: shop.id, title: "顾客反馈", mode: "feedback",
  review: { id: "visit1", shopId: shop.id, shopName: shop.name, sourceKind: "internal_feedback",
    sourceLabel: "内部反馈", text: "等了很久。", score: 2, submitted: timestamp, pointLabel: "靠窗", itemName: null },
  facts: EMPTY_B2_FACTS, draft: "让您久等了，抱歉。", ...reviewedVersion(2, 1),
  approvedVersion: null, approvedAt: null, copiedAt: null, manuallyRepliedAt: null, handlingStatus: "pending",
  handlingNote: "", analysis: null, questions: [], messages: [], run: null, runError: null, createdAt: timestamp, updatedAt: timestamp,
};
const undrafted: B2Task = { ...base, draft: "", draftVersion: 0, reviewedDraft: null };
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
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
});

/** 触发当前可见的按钮。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 敏感反馈不参加批量操作，撤销只能使用成功回执的版本。 */
it("全选排除需核实反馈，刷新保留同版勾选，撤销使用审核后的新版本", async (): Promise<void> => {
  const approved = { ...base, ...reviewedVersion(3, 1), decision: { kind: "adopt", at: timestamp, draftVersion: 1, draft: base.draft } };
  const restored = { ...base, ...reviewedVersion(4, 1) };
  const api = respond(list([base, flagged]), list([base, flagged]), Response.json({ tasks: [approved] }),
    list([flagged]), Response.json({ tasks: [restored] }), list([restored, flagged]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("需核实款项");
  expect(screen.queryByLabelText(/选择第 . 条反馈/)).toBeNull();
  click("批量处理");
  expect(screen.getByLabelText("选择第 2 条反馈")).toBeDisabled();
  expect(screen.getByLabelText("选择第 2 条反馈")).toHaveAccessibleDescription("需核实款项");
  expect(screen.getByLabelText("全选待起草")).toBeDisabled();
  fireEvent.click(screen.getByLabelText("选择第 1 条反馈"));
  click("刷新评价列表");
  await waitFor(/** 同版手动刷新允许继续审核。 */ (): void => {
    expect(screen.getByRole("button", { name: "采用所选 (1)" })).toBeEnabled();
  });
  click("采用所选 (1)");
  await screen.findByText("已采用 1 条，未发送。");
  expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({
    action: "adopt", shopId: shop.id, scope: "batch", items: [{ id: base.id, revision: 2, draftVersion: 1 }],
  });
  await waitFor(/** 等待本页更新结束。 */ (): void => { expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled(); });
  click("撤销");
  await screen.findByText("已撤销本次操作。");
  expect(JSON.parse(String(api.mock.calls[4][1]?.body))).toMatchObject({ action: "reopen", items: [{ id: base.id, revision: 3 }] });
});

/** 混选后仅提交两条无稿项，刷新只保留未参与操作的已审校稿。 */
it("五星、无评分和已有稿件混选时只起草无稿项，完成后不沿用起草勾选", async (): Promise<void> => {
  const five = { ...base.review, id: "five", score: 5, text: "很细心。" };
  const note = { ...base.review, id: "note", sourceKind: "platform_review" as const, score: null, text: "体验不错。" };
  const feedbacks = [five, note, base.review, flagged.review];
  const generated = [five, note].map(/** 新稿已有审校记录，仍待商家重新勾选。 */
    (review: B2Review): B2Task => ({ ...base, review, id: "task-" + review.id }));
  const progress = { batchId: "drafts", total: 2, queued: 2, running: 0, ready: 0, failed: 0, cancelled: 0 };
  const api = respond(list([base, flagged], { feedbacks }),
    Response.json({ tasks: generated, progress }), list([base, flagged, ...generated], { feedbacks }),
    Response.json({ progress: { ...progress, queued: 0, ready: 2 } }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: "批量处理" }));
  fireEvent.click(await screen.findByLabelText("全选待起草"));
  expect(screen.getByLabelText("选择第 3 条反馈")).not.toBeChecked();
  expect(screen.queryByRole("button", { name: /采用所选/u })).toBeNull();
  fireEvent.click(screen.getByLabelText("选择第 3 条反馈"));
  expect(screen.getByRole("button", { name: "采用所选 (1)" })).toBeEnabled();
  expect(screen.getByText("已选 3 条")).toBeVisible();
  expect(screen.getByRole("button", { name: "无需回复 (1)" })).toBeEnabled();
  click("批量起草 (2)");
  await screen.findByText("已生成 2 条草稿");
  expect(api.mock.calls[1][0]).toBe("/api/b2/batch");
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({
    action: "draft", shopId: shop.id, items: [{ feedbackId: five.id }, { feedbackId: note.id }],
  });
  expect(screen.getByLabelText("选择第 1 条反馈")).not.toBeChecked();
  expect(screen.getByLabelText("选择第 2 条反馈")).not.toBeChecked();
  expect(screen.getByLabelText("选择第 3 条反馈")).toBeChecked();
  expect(screen.getByLabelText("选择第 4 条反馈")).toBeDisabled();
  expect(screen.getByLabelText("全选待起草")).toBeDisabled();
});

it("已在起草、需单独重试的记录显示禁用原因，恢复的批次可取消，失败重试带原任务版本", async () => {
  const queued = { ...undrafted, automation: { attempts: 0, nextAt: 1, batchId: "batch1" } };
  const failedEdit = { ...base, id: "edited", review: { ...base.review, id: "edited" }, runError: "未完成" };
  const failed = { ...undrafted, id: "failed", review: { ...base.review, id: "failed" }, runError: "未完成" };
  const retryItems = [{ feedbackId: "failed", task: { id: "failed", revision: 2, draftVersion: 0 } }];
  const progress = { batchId: "batch1", total: 2, queued: 1, running: 0, ready: 0, failed: 1, cancelled: 0, retryItems };
  const retried = { ...progress, batchId: "batch2", total: 1, failed: 0, retryItems: [] };
  const api = respond(list([queued, failedEdit, failed], { activeBatches: [progress] }),
    Response.json({ progress: { ...progress, queued: 0, cancelled: 1 } }),
    list([{ ...queued, automation: null }, failedEdit, failed]),
    Response.json({ tasks: [failed], progress: retried }), list([queued], { activeBatches: [retried] }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("批量起草 1/2");
  click("批量处理");
  expect(screen.getByLabelText("选择第 1 条反馈")).toBeDisabled();
  expect(screen.getByLabelText("选择第 1 条反馈")).toHaveAccessibleDescription("等待起草");
  expect(screen.getByLabelText("选择第 2 条反馈")).toBeDisabled();
  expect(screen.getByLabelText("选择第 2 条反馈")).toHaveAccessibleDescription("改写失败，请单独重试");
  expect(screen.getByLabelText("选择第 3 条反馈")).toBeEnabled();
  click("取消起草");
  await screen.findByText("1 条已取消");
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({ shopId: shop.id, action: "cancel", batchId: "batch1" });
  await waitFor(() => expect(screen.getByRole("button", { name: "重试失败项 (1)" })).toBeEnabled());
  click("重试失败项 (1)");
  await screen.findByText("批量起草 0/1");
  expect(JSON.parse(String(api.mock.calls[3][1]?.body))).toEqual({ shopId: shop.id, action: "draft", items: retryItems });
});

it("失败项已由其他设备处理时，刷新批次后移除过期的重试操作", async () => {
  const task = { ...undrafted, runError: "未完成" };
  const retryItems = [{ feedbackId: task.review.id, task: { id: task.id, revision: 2, draftVersion: 0 } }];
  const progress = { batchId: "changed", total: 1, queued: 0, running: 0, ready: 0, failed: 1, cancelled: 0 };
  respond(list([], { feedbacks: [base.review] }),
    Response.json({ tasks: [task], progress: { ...progress, queued: 1, failed: 0 } }), list([task]),
    Response.json({ progress: { ...progress, retryItems } }),
    Response.json({ error: "回复内容或状态已有更新" }, { status: 409 }), list([{ ...base, ...reviewedVersion(3, 1) }]),
    Response.json({ progress }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: "批量处理" }));
  fireEvent.click(await screen.findByLabelText("选择第 1 条反馈"));
  click("批量起草 (1)");
  fireEvent.click(await screen.findByRole("button", { name: "重试失败项 (1)" }));
  await screen.findByText("回复内容或状态已有更新");
  await waitFor(() => expect(screen.queryByRole("button", { name: /重试失败项/ })).toBeNull());
  expect(screen.getByText(base.draft)).toBeVisible();
  expect(screen.getByLabelText("选择第 1 条反馈")).not.toBeChecked();
});

/** 无稿原评只允许批量起草，退出批量后可明确跳过这一条。 */
it("无任务原评逐条跳过，撤销仍按单条范围使用新建任务的版本", async (): Promise<void> => {
  const feedbacks = [base.review];
  const saved = { ...undrafted, revision: 3 };
  const skipped = { ...undrafted, decision: { kind: "skip", at: timestamp, draft: "", draftVersion: 0 } };
  const api = respond(list([], { feedbacks, total: 1 }), Response.json({ task: undrafted }),
    Response.json({ tasks: [skipped] }), list([]),
    Response.json({ tasks: [saved] }), list([saved]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: "批量处理" }));
  fireEvent.click(await screen.findByLabelText("选择第 1 条反馈"));
  expect(screen.getByLabelText("选择第 1 条反馈")).toHaveAccessibleDescription("仅可批量起草");
  expect(screen.getByRole("button", { name: "批量起草 (1)" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: /无需回复|采用所选/ })).toBeNull();
  click("退出批量");
  fireEvent.click(screen.getByRole("button", { name: /等了很久/u }));
  fireEvent.click(await screen.findByRole("button", { name: "无需回复" }));
  await screen.findByText("已将 1 条标为无需回复。");
  expect(api.mock.calls[1][0]).toBe("/api/b2/tasks");
  expect(api.mock.calls[2][0]).toBe("/api/b2/review");
  expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({
    shopId: shop.id, action: "skip", scope: "single", items: [{ id: base.id, revision: 2, draftVersion: 0 }],
  });
  await waitFor(/** 列表刷新后可撤销。 */ (): void => { expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled(); });
  click("撤销");
  await screen.findByText("已撤销本次操作。");
  expect(api.mock.calls[4][0]).toBe("/api/b2/review");
  expect(JSON.parse(String(api.mock.calls[4][1]?.body))).toEqual({
    shopId: shop.id, action: "reopen", scope: "single", items: [{ id: base.id, revision: 2, draftVersion: 0 }],
  });
});

it("混选跳过只处理已审校稿，即使只有一条也按批量决定和撤销",
  /** 同时给出无稿、未审校稿和已审校稿，核对按钮计数、请求范围与回执后的选择。 */
  async (): Promise<void> => {
    const pending = { ...base.review, id: "pending" };
    const manual = { ...base, id: "manual", review: { ...base.review, id: "manual" }, reviewedDraft: null };
    const feedbacks = [pending, manual.review, base.review];
    const skipped = { ...base, ...reviewedVersion(3, 1), decision: { kind: "skip", at: timestamp, draftVersion: 1, draft: base.draft } };
    const restored = { ...base, ...reviewedVersion(4, 1) };
    const api = respond(list([manual, base], { feedbacks, total: 3 }), Response.json({ tasks: [skipped] }),
      list([manual], { feedbacks: [pending, manual.review], total: 2 }), Response.json({ tasks: [restored] }),
      list([manual, restored], { feedbacks, total: 3 }));
    render(<B2Workspace shop={shop} shops={[shop]} />);
    fireEvent.click(await screen.findByRole("button", { name: "批量处理" }));
    expect(screen.getByText("可选 2 条")).toBeVisible();
    fireEvent.click(screen.getByLabelText("全选待起草"));
    fireEvent.click(screen.getByLabelText("选择第 3 条反馈"));
    expect(screen.getByText("已选 2 条")).toBeVisible();
    expect(screen.getByLabelText("选择第 2 条反馈")).toBeDisabled();
    expect(screen.getByRole("button", { name: "批量起草 (1)" })).toBeEnabled();
    click("无需回复 (1)");
    await screen.findByText("已将 1 条标为无需回复。");
    expect(api.mock.calls[1][0]).toBe("/api/b2/review");
    expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({
      shopId: shop.id, action: "skip", scope: "batch", items: [{ id: base.id, revision: 2, draftVersion: 1 }],
    });
    await waitFor(/** 无稿原评未参与跳过，应当保留勾选。 */ (): void => {
      expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled();
      expect(screen.getByLabelText("选择第 1 条反馈")).toBeChecked();
    });
    expect(screen.queryByRole("button", { name: /无需回复|采用所选/ })).toBeNull();
    click("撤销");
    expect(await screen.findByLabelText("选择第 3 条反馈")).not.toBeChecked();
    expect(screen.getByLabelText("选择第 1 条反馈")).toBeChecked();
    expect(JSON.parse(String(api.mock.calls[3][1]?.body))).toEqual({
      shopId: shop.id, action: "reopen", scope: "batch", items: [{ id: base.id, revision: 3, draftVersion: 1 }],
    });
  },
);

it("批量决定遇到并发改稿时刷新资格，重新审校后也不恢复旧勾选",
  /** 版本冲突整批未提交，刷新只剔除已失效的选择，同版的另一条仍待商家决定。 */
  async (): Promise<void> => {
    const other = { ...base, id: "other", review: { ...base.review, id: "other" } };
    const changed = { ...base, revision: 3, draftVersion: 2, reviewedDraft: null, draft: "抱歉耽误您的时间了。" };
    const reviewed = { ...changed, ...reviewedVersion(4, 2) };
    respond(list([base, other]), Response.json({ error: "回复内容或状态已有更新" }, { status: 409 }),
      list([changed, other]), list([reviewed, other]));
    render(<B2Workspace shop={shop} shops={[shop]} />);
    fireEvent.click(await screen.findByRole("button", { name: "批量处理" }));
    fireEvent.click(screen.getByLabelText("选择第 1 条反馈"));
    fireEvent.click(screen.getByLabelText("选择第 2 条反馈"));
    click("采用所选 (2)");
    await screen.findByText(changed.draft);
    expect(screen.getByRole("alert")).toHaveTextContent("回复内容或状态已有更新");
    expect(screen.getByLabelText("选择第 1 条反馈")).toBeDisabled();
    expect(screen.getByLabelText("选择第 2 条反馈")).toBeChecked();
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    click("刷新评价列表");
    await waitFor(/** 资格恢复后需重新确认新稿。 */ (): void => {
      expect(screen.getByLabelText("选择第 1 条反馈")).toBeEnabled();
    });
    expect(screen.getByLabelText("选择第 1 条反馈")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "采用所选 (1)" })).toBeEnabled();
  },
);

/** 手改后立即提交，审核必须等待最新正文落库。 */
it("需要单条审核时在详情编辑，提交手动保存的新版本", async (): Promise<void> => {
  const changed = { ...flagged, draft: "很抱歉，款项还需核实。", revision: 3, draftVersion: 2, reviewedDraft: null };
  const api = respond(list([flagged]), Response.json({ task: flagged }), Response.json({ task: changed }),
    Response.json({ tasks: [{ ...changed, revision: 4 }] }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: /扫码后扣了两次款/u }));
  const drawer = within(await screen.findByRole("region", { name: "评价详情" }));
  fireEvent.change(drawer.getByLabelText("回复草稿"), { target: { value: changed.draft } });
  click("更多");
  click("只采用");
  fireEvent.click(await screen.findByRole("button", { name: "确认采用" }));
  await screen.findByText("已采用 1 条，未发送。");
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
  fireEvent.click(await screen.findByRole("button", { name: "批量处理" }));
  fireEvent.click(await screen.findByLabelText("选择第 1 条反馈"));
  click("下一页");
  await screen.findByText("第 2 / 2 页");
  expect(api.mock.calls[1][0]).toContain("page=2");
  expect(screen.getByLabelText("选择第 1 条反馈")).not.toBeChecked();
  click("历史记录");
  fireEvent.click(await screen.findByRole("button", { name: /已回复/u }));
  const drawer = within(await screen.findByRole("region", { name: "回复记录" }));
  expect(drawer.getByText(replied.repliedDraft)).toBeVisible();
  expect(drawer.queryByLabelText("回复草稿")).toBeNull();
  expect(drawer.queryByText("移回待处理")).toBeNull();
});

/** 进入后台排队任务不会主动重复发送起草请求，停止后仍由商家决定下一步。 */
it("深链打开排队任务可以停止，未重复生成", async (): Promise<void> => {
  const pending = { ...undrafted, automation: { attempts: 0, nextAt: 1 } };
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
  await screen.findByText("暂无待处理评价");
  click("门店回复偏好");
  const checkbox = screen.getByLabelText("自动起草回复");
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  click("保存回复偏好");
  await waitFor(/** 抽屉关闭后同步最新列表。 */ (): void => { expect(api).toHaveBeenCalledTimes(3); });
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toMatchObject({ autoDraft: false, version: 3, shopId: shop.id });
});

/** 检查服务端范围与客户端交互彼此隔离。 */
it("默认全部星级，筛选暂存与应用隔离，切换需跟进和历史均重置", async (): Promise<void> => {
  const high = { ...flagged, review: { ...flagged.review, score: 5 }, draft: "", runError: "中断" };
  const counts = { pendingCount: 8, followCount: 3, historyCount: 4 };
  const api = respond(list([high, base], counts), list([high], counts), list([high], counts), list([], counts));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("需核实款项");
  expect(within(screen.getByRole("article", { name: "第 1 条反馈" })).getByText("起草失败")).toBeVisible();
  expect(api.mock.calls[0][0]).not.toMatch(/scope=|scores?=/u);
  click("批量处理");
  fireEvent.click(screen.getByLabelText("选择第 2 条反馈"));
  click("筛选");
  fireEvent.change(screen.getByLabelText("来源"), { target: { value: "dianping" } });
  fireEvent.change(screen.getByLabelText("评价时间"), { target: { value: "7" } });
  fireEvent.click(screen.getByLabelText("跟随门店自动起草偏好"));
  click("5 星");
  click("无评分");
  expect(screen.getByLabelText("跟随门店自动起草偏好")).not.toBeChecked();
  expect(screen.getByLabelText("选择第 2 条反馈")).toBeChecked();
  expect(api).toHaveBeenCalledTimes(1);
  click("应用筛选");
  await waitFor(/** 等待新分页内容。 */ (): void => { expect(screen.queryByLabelText("选择第 2 条反馈")).toBeNull(); });
  expect(screen.getByRole("button", { name: "已筛选" })).toHaveFocus();
  const params = new URL(String(api.mock.calls[1][0]), "https://test.invalid").searchParams;
  expect(Object.fromEntries(params)).toEqual({
    shop: "store", tab: "pending", page: "1", days: "7", scores: "5,none", source: "dianping",
  });
  expect(screen.getByRole("button", { name: "待处理" })).toHaveTextContent("8");
  expect(screen.getByRole("button", { name: "需跟进" })).toHaveTextContent("3");
  click("需跟进");
  await waitFor(/** 已加载跨状态的跟进列表。 */ (): void => {
    expect(screen.getByRole("button", { name: "需跟进" })).toHaveAttribute("aria-pressed", "true");
  });
  expect(api.mock.calls[2][0]).toMatch(/tab=follow&page=1$/u);
  expect(screen.queryByLabelText("选择第 1 条反馈")).toBeNull();
  click("筛选");
  expect(screen.queryByLabelText("跟随门店自动起草偏好")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  click("历史记录");
  await screen.findByText("暂无历史记录");
  expect(api.mock.calls[3][0]).toMatch(/tab=history&page=1$/u);
  expect(api.mock.calls.every(/** 纯查询不会请求模型或创建任务。 */ ([, init]): boolean => !init?.method)).toBe(true);
});

/** 取消和重置都不直接改查询，状态选项始终保留。 */
it("再次点击、点击外部与 Esc 放弃更改，重置不影响状态", async (): Promise<void> => {
  const api = respond(list([base]), list([base]), list([base]), list([base]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText(base.review.text);
  const trigger = screen.getByRole("button", { name: "筛选" });
  click("筛选");
  click("无评分");
  click("筛选");
  expect(screen.queryByRole("dialog")).toBeNull();
  click("筛选");
  expect(screen.getByRole("button", { name: "无评分" })).toHaveAttribute("aria-pressed", "false");
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("dialog")).toBeNull();
  click("筛选");
  fireEvent.change(screen.getByLabelText("评价时间"), { target: { value: "1" } });
  fireEvent.keyDown(document, { key: "Escape" });
  expect(trigger).toHaveFocus();
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("回复状态"), { target: { value: "busy" } });
  await waitFor(/** 状态切换仍保留列表。 */ (): void => {
    expect(screen.getByRole("button", { name: "待处理" })).toBeEnabled();
  });
  click("筛选");
  expect(screen.getByLabelText("评价时间")).toHaveValue("");
  click("4 星");
  fireEvent.click(screen.getByLabelText("跟随门店自动起草偏好"));
  expect(screen.getByRole("button", { name: "4 星" })).toHaveAttribute("aria-pressed", "false");
  click("应用筛选");
  await screen.findByText("跟随起草偏好");
  expect(api.mock.calls[2][0]).toContain("scope=auto");
  click("已筛选");
  click("重置");
  expect(screen.getByLabelText("跟随门店自动起草偏好")).not.toBeChecked();
  expect(api).toHaveBeenCalledTimes(3);
  click("应用筛选");
  await screen.findByRole("button", { name: "筛选" });
  expect(api.mock.calls[3][0]).toMatch(/page=1&status=busy$/u);
});

/** 先后选择状态时只接受最新请求，失败恢复成功条件。 */
it("快速修改状态会取消旧查询，加载失败时回退已显示的范围", async (): Promise<void> => {
  const api = respond(list([base]));
  let finish!: (response: Response) => void;
  api.mockImplementationOnce(/** 挂起较早的请求。 */ () => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(list([base, flagged]))
    .mockResolvedValueOnce(Response.json({ error: "本次读取失败" }, { status: 503 }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText(base.review.text);
  const status = screen.getByLabelText("回复状态");
  fireEvent.change(status, { target: { value: "pending" } });
  fireEvent.change(status, { target: { value: "ready" } });
  expect(api.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await screen.findByText("需核实款项");
  finish(list([]));
  fireEvent.change(status, { target: { value: "failed" } });
  await screen.findByText("本次读取失败");
  expect(status).toHaveValue("ready");
  expect(screen.getAllByRole("article")).toHaveLength(2);
});

/** 样例排序和文本换行都与提交内容一致。 */
it("前四条样例生效，备用样例可排序，不再拆分文本里的横线", async (): Promise<void> => {
  const preferences = { ...EMPTY_B2_PREFERENCES, examples: ["一", "二", "三", "四", "五"] };
  const api = respond(list([], { preferences }), Response.json({ preferences }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("暂无待处理评价");
  click("门店回复偏好");
  expect(screen.getByText("样例 5 · 备用")).toBeVisible();
  click("上移样例 5");
  expect(screen.getByLabelText("回复样例 4")).toHaveValue("五");
  click("删除样例 5");
  click("添加样例");
  const input = "谢谢\n---\n下次见";
  fireEvent.change(screen.getByLabelText("回复样例 5"), { target: { value: input } });
  click("保存回复偏好");
  await waitFor(/** 保存后刷新门店列表。 */ (): void => { expect(api).toHaveBeenCalledTimes(3); });
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toMatchObject({ examples: ["一", "二", "三", "五", input] });
});

/** 预览中只有疑似重复记录时，保留核对信息但不提供确认导入。 */
it("导入预览明确列出疑似重复，没有可导入的行时可重新选文件", async (): Promise<void> => {
  const api = respond(list([]), Response.json({
    count: 0, skipped: 2, preview: [], digest: "abc", suspected: 1, suspectedPreview: ["五星，2026-05-10（仅有日期）"],
  }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("暂无待处理评价");
  click("添加评价");
  click("表格导入");
  const input = screen.getByLabelText("评价表格");
  fireEvent.change(input, { target: { files: [new File(["abc"], "sample.csv")] } });
  click("预览表格");
  await screen.findByText(/1 条疑似重复/u);
  expect(screen.getByText(/仅有日期/u)).toBeVisible();
  expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
  fireEvent.change(input, { target: { files: [new File(["def"], "fixed.csv")] } });
  expect(screen.getByRole("button", { name: "预览表格" })).toBeEnabled();
  expect(api).toHaveBeenCalledTimes(2);
});

/** 手写入口只创建空任务，不会隐式请求模型审校。 */
it("查看未起草原评可直接手写，不触发模型", async (): Promise<void> => {
  const api = respond(list([], { feedbacks: [base.review], total: 1 }), Response.json({ task: undrafted }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: /等了很久/u }));
  const drawer = within(await screen.findByRole("region", { name: "评价详情" }));
  expect(drawer.getByLabelText("回复草稿")).toHaveValue("");
  expect(api).toHaveBeenCalledTimes(2);
});

it("可仅选择任意星级或投诉入队，关闭全部条件须先关闭自动起草", async () => {
  const api = respond(list([]), Response.json({ preferences: EMPTY_B2_PREFERENCES }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("暂无待处理评价");
  click("门店回复偏好");
  const drawer = within(await screen.findByRole("dialog", { name: "门店回复偏好" }));
  for (const score of [1, 2]) fireEvent.click(drawer.getByLabelText(score + " 星"));
  click("保存回复偏好");
  expect(await drawer.findByRole("alert")).toHaveTextContent("至少选择");
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(drawer.getByLabelText("5 星"));
  fireEvent.click(drawer.getByLabelText(/投诉或改进建议/));
  click("保存回复偏好");
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toMatchObject({ autoScores: [5], autoComplaints: true });
});

it("全部星级仅在保存当前门店偏好后生效", async () => {
  const api = respond(list([]), Response.json({ preferences: EMPTY_B2_PREFERENCES }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("暂无待处理评价");
  click("门店回复偏好");
  const drawer = within(await screen.findByRole("dialog", { name: "门店回复偏好" }));
  fireEvent.click(drawer.getByRole("button", { name: "全部星级" }));
  for (const score of [1, 2, 3, 4, 5]) expect(drawer.getByLabelText(score + " 星")).toBeChecked();
  expect(api).toHaveBeenCalledTimes(1);
  click("保存回复偏好");
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toMatchObject({ autoScores: [1, 2, 3, 4, 5] });
});


/** 宽屏自动显示首项但绝不因为展示或筛选创建任务。 */
it("桌面首项复用已有稿，筛到未起草评价只读，显式手写再建档", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 模拟桌面布局。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const other = { ...base.review, id: "no-task", text: "服务不错" };
  const api = respond(list([base]), list([], { feedbacks: [other], total: 1 }),
    Response.json({ task: { ...undrafted, review: other } }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  expect(await screen.findByLabelText("回复草稿")).toHaveValue(base.draft);
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("回复状态"), { target: { value: "pending" } });
  const write = await screen.findByRole("button", { name: "手写回复" });
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls[1][1]?.method).toBeUndefined();
  fireEvent.click(write);
  expect(await screen.findByLabelText("回复草稿")).toHaveValue("");
  expect(api.mock.calls[2][0]).toBe("/api/b2/tasks");
  expect(api).toHaveBeenCalledTimes(3);
});

/** 深链指定的任务拥有首屏优先权，列表先到也不能抢占右侧编辑区。 */
it("桌面打开第二条深链，详情请求未完成时不会闪现第一条原评或稿件", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 同时展示列表和详情。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const second = { ...flagged, draft: "我们会先核对扣款记录。" };
  const detail = Promise.withResolvers<Response>();
  const api = respond(list([base, second])).mockReturnValueOnce(detail.promise);
  render(<B2Workspace shop={shop} shops={[shop]} initialTaskId={second.id} />);
  const first = await screen.findByRole("article", { name: "第 1 条反馈" });
  expect(first).toHaveTextContent(base.review.text);
  expect(api.mock.calls[1][0]).toBe("/api/b2/tasks/" + second.id);
  expect(screen.queryByRole("region", { name: "评价详情" })?.textContent ?? "").not.toContain(base.review.text);
  expect(screen.queryByDisplayValue(base.draft)).toBeNull();
  detail.resolve(Response.json({ task: second }));
  await waitFor(/** 最终展示深链指向的评价和对应稿件。 */ (): void => {
    expect(screen.getByRole("region", { name: "顾客反馈原文" })).toHaveTextContent(second.review.text);
    expect(screen.getByLabelText("回复草稿")).toHaveValue(second.draft);
  });
});

/** 跨页会先读取列表、再读取目标详情。把两个请求拆开，核对中间一次提交后的页面。 */
it("手机跨页切换评价，下一页已到但目标详情未到时保留原编辑区", async (): Promise<void> => {
  const firstPage = Array.from({ length: B2_PAGE_SIZE - 1 },
    /** 首项与末项内容不同，能识别错误的自动选中。 */ (_, index): B2Task => ({
      ...base, id: "task-" + index, review: { ...base.review, id: "visit-" + index, text: "堂食评价 " + index },
    }));
  const total = B2_PAGE_SIZE + 1;
  const page = Promise.withResolvers<Response>();
  const detail = Promise.withResolvers<Response>();
  const api = respond(list([...firstPage, base], { total }), Response.json({ task: base }))
    .mockReturnValueOnce(page.promise).mockReturnValueOnce(detail.promise);
  render(<B2Workspace shop={shop} shops={[shop]} initialTaskId={base.id} />);
  await screen.findByText(B2_PAGE_SIZE + " / " + total);
  const editor = screen.getByLabelText("回复草稿");
  click("下一条");
  expect(api.mock.calls[2][0]).toContain("page=2");
  await act(/** 让第二页列表更新完成，单条详情继续挂起。 */ async (): Promise<void> => {
    page.resolve(list([flagged], { page: 2, total }));
  });
  expect(api.mock.calls[3][0]).toBe("/api/b2/tasks/" + flagged.id);
  expect(screen.getByRole("region", { name: "顾客反馈原文" })).toHaveTextContent(base.review.text);
  expect(screen.getByLabelText("回复草稿")).toBe(editor);
  detail.resolve(Response.json({ task: flagged }));
  await screen.findByText(total + " / " + total);
  expect(screen.getByRole("region", { name: "顾客反馈原文" })).toHaveTextContent(flagged.review.text);
});

/** 无任务的相邻评价还需要建档，等待期间不应把商家送回列表。 */
it("手机采用后等待下一条建档时保留详情，成功后直接切入下一条", async (): Promise<void> => {
  const next = { ...undrafted, id: "next", review: { ...base.review, id: "new-review", text: "环境很舒适。" } };
  const adopted = { ...base, revision: 3, decision: { kind: "adopt", at: timestamp, draftVersion: 1, draft: base.draft } };
  const page = Promise.withResolvers<Response>();
  const create = Promise.withResolvers<Response>();
  const api = respond(list([base], { feedbacks: [base.review, next.review], total: 2 }), Response.json({ task: base }),
    Response.json({ tasks: [adopted] })).mockReturnValueOnce(page.promise).mockReturnValueOnce(create.promise);
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: /等了很久/u }));
  fireEvent.click(await screen.findByRole("button", { name: "更多" }));
  click("只采用");
  await waitFor(/** 确认采用已经成功，开始刷新队列。 */ (): void => { expect(api).toHaveBeenCalledTimes(4); });
  await act(/** 新列表只剩一条尚无任务的原评。 */ async (): Promise<void> => {
    page.resolve(list([], { feedbacks: [next.review], total: 1 }));
  });
  expect(api.mock.calls[4][0]).toBe("/api/b2/tasks");
  expect(JSON.parse(String(api.mock.calls[4][1]?.body))).toMatchObject({ feedbackId: next.review.id });
  expect(screen.getByRole("region", { name: "顾客反馈原文" })).toHaveTextContent(base.review.text);
  expect(screen.getByRole("button", { name: "列表" })).toBeVisible();
  create.resolve(Response.json({ task: next }));
  await waitFor(/** 建档完成后直接显示新原评与空稿。 */ (): void => {
    expect(screen.getByRole("region", { name: "顾客反馈原文" })).toHaveTextContent(next.review.text);
    expect(screen.getByLabelText("回复草稿")).toHaveValue("");
  });
  expect(api).toHaveBeenCalledTimes(5);
});

/** 窄屏仅主动点开时出现详情，返回保留过滤条件和位置。 */
it("手机从列表点开、切换和返回，保留当前筛选", async (): Promise<void> => {
  const api = respond(list([base, flagged]), list([base, flagged]), Response.json({ task: base }),
    Response.json({ task: flagged }), list([base, flagged]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText(base.review.text);
  expect(screen.queryByLabelText("回复草稿")).toBeNull();
  click("筛选");
  click("2 星");
  click("应用筛选");
  await waitFor(/** 等待应用完成。 */ (): void => {
    expect(screen.getByRole("button", { name: "待处理" })).toBeEnabled();
  });
  const panel = screen.getByRole("article", { name: "第 1 条反馈" }).parentElement!;
  panel.scrollTop = 65;
  fireEvent.click(screen.getByRole("button", { name: /等了很久/u }));
  await screen.findByLabelText("回复草稿");
  expect(screen.getByRole("button", { name: "上一条" })).toBeDisabled();
  click("下一条");
  await screen.findByText("2 / 2");
  click("列表");
  await waitFor(/** 返回后重读本页。 */ (): void => { expect(api).toHaveBeenCalledTimes(5); });
  expect(screen.queryByLabelText("回复草稿")).toBeNull();
  expect(api.mock.calls[4][0]).toContain("scores=2");
  expect(panel.scrollTop).toBe(65);
});

/** 采用后优先选择原结果的下一条，即使服务端重排；撤销回原评，不影响剪贴板。 */
it("采用并复制后切到原顺序下一条，撤销恢复原评价和位置", async (): Promise<void> => {
  const previous = { ...base, id: "prev", review: { ...base.review, id: "visit0", text: "餐品很适合小朋友。" } };
  const next = { ...base, id: "next", review: { ...base.review, id: "visit3", text: "出餐速度很快。" }, draft: "谢谢您的鼓励！" };
  const adopted = { ...base, revision: 3, decision: { kind: "adopt", at: timestamp, draftVersion: 1, draft: base.draft } };
  const restored = { ...base, revision: 4 };
  const api = respond(list([previous, base, next]), Response.json({ task: base }),
    Response.json({ task: { ...base, copiedAt: timestamp } }), Response.json({ tasks: [adopted] }),
    list([previous, next]), Response.json({ tasks: [restored] }), list([previous, restored, next]));
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<B2Workspace shop={shop} shops={[shop]} />);
  const row = await screen.findByRole("article", { name: "第 2 条反馈" });
  const panel = row.parentElement!;
  panel.scrollTop = 82;
  fireEvent.click(within(row).getByRole("button"));
  fireEvent.click(await screen.findByRole("button", { name: "采用并复制" }));
  await waitFor(/** 服务器确认采用后前进。 */ (): void => {
    expect(screen.getByLabelText("回复草稿")).toHaveValue(next.draft);
  });
  expect(writeText).toHaveBeenCalledWith(base.draft);
  expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toMatchObject({ action: "copied", draftVersion: 1 });
  expect(JSON.parse(String(api.mock.calls[3][1]?.body))).toMatchObject({ action: "adopt", scope: "single" });
  expect(screen.getByText("已采用并复制。")).toBeVisible();
  panel.scrollTop = 1;
  click("撤销");
  await waitFor(/** 撤销使用原决定的版本且焦点回到原任务。 */ (): void => {
    expect(screen.getByLabelText("回复草稿")).toHaveValue(base.draft);
  });
  expect(panel.scrollTop).toBe(82);
  expect(JSON.parse(String(api.mock.calls[5][1]?.body))).toMatchObject({
    action: "reopen", items: [{ id: base.id, revision: 3, draftVersion: 1 }],
  });
  expect(writeText).toHaveBeenCalledOnce();
});

/** 决定已成功但下一页读取失败，当前快照不得重新成为可采用的稿件。 */
it("桌面首条采用成功后刷新失败，显示已采用并保留原决定的撤销", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 首条由宽屏自动选中。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const adopted = { ...base, revision: 3, decision: { kind: "adopt", at: timestamp, draftVersion: 1, draft: base.draft } };
  const api = respond(list([base]), Response.json({ task: { ...base, copiedAt: timestamp } }), Response.json({ tasks: [adopted] }),
    Response.json({ error: "列表暂时离线" }, { status: 503 }));
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: "采用并复制" }));
  await screen.findByText("列表暂时离线");
  expect(await screen.findByRole("heading", { name: "已采用" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "采用并复制" })).toBeNull();
  expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(base.draft);
  expect(api).toHaveBeenCalledTimes(4);
});

/** 断网时只读核对，无法证明哪一窗口做出的同文决定，不能直接撤销。 */
it("采用请求超时只回读一次，相同决定可继续，未收到直接回执时无撤销", async (): Promise<void> => {
  const adopted = { ...base, revision: 3, decision: { kind: "adopt", at: timestamp, draftVersion: 1, draft: base.draft } };
  const api = respond(list([base]), Response.json({ task: base }),
    Response.json({ error: "请求超时" }, { status: 504 }), Response.json({ task: adopted }), list([]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: /等了很久/u }));
  fireEvent.click(await screen.findByRole("button", { name: "更多" }));
  click("只采用");
  await screen.findByText("暂无待处理评价");
  expect(screen.getByText("这条回复已采用。")).toBeVisible();
  expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
  expect(api.mock.calls[2][0]).toBe("/api/b2/review");
  expect(api.mock.calls[3][0]).toBe("/api/b2/tasks/first");
  expect(api.mock.calls[3][1]?.method).toBeUndefined();
  expect(api).toHaveBeenCalledTimes(5);
});

/** 无法确认时允许重新读取，商家决定是否再试。 */
it("断网后回读不到相同决定时停留当前稿件，不自动重试", async (): Promise<void> => {
  const api = respond(list([base]), Response.json({ task: base }), Response.json({ error: "超时" }, { status: 504 }),
    Response.json({ task: base }), Response.json({ task: base }));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  fireEvent.click(await screen.findByRole("button", { name: /等了很久/u }));
  fireEvent.click(await screen.findByRole("button", { name: "更多" }));
  click("只采用");
  await screen.findByText(/暂时无法确认操作结果/u);
  expect(api).toHaveBeenCalledTimes(4);
  expect(screen.getByLabelText("回复草稿")).toHaveValue(base.draft);
  expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
  click("重新读取");
  await waitFor(/** 只读重查成功解除锁定。 */ (): void => { expect(screen.queryByText(/暂时无法确认操作结果/u)).toBeNull(); });
  expect(api.mock.calls[4][0]).toBe("/api/b2/tasks/first");
  expect(api.mock.calls[4][1]?.method).toBeUndefined();
});

/** 精确重试成功后保持本条，清除已不匹配的失败状态，并保留来源与时间。 */
it("在起草失败中重试，手机详情不会随筛选刷新而关闭", async (): Promise<void> => {
  const failed: B2Task = { ...undrafted, runError: "生成中断", request: { id: crypto.randomUUID(), action: "draft" } };
  const updated = { ...base, ...reviewedVersion(4, 1) };
  const api = respond(list([failed]), list([failed]), list([failed]), Response.json({ task: failed }),
    Response.json({ task: updated }), list([flagged, updated]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByText("起草失败", { selector: "span" });
  click("筛选");
  fireEvent.change(screen.getByLabelText("来源"), { target: { value: "internal_feedback" } });
  fireEvent.change(screen.getByLabelText("评价时间"), { target: { value: "7" } });
  click("应用筛选");
  const status = screen.getByLabelText("回复状态");
  await waitFor(/** 等待弹层查询结束。 */ (): void => { expect(status).toBeEnabled(); });
  fireEvent.change(status, { target: { value: "failed" } });
  await waitFor(/** 确认读到失败范围。 */ (): void => { expect(status).toBeEnabled(); });
  fireEvent.click(screen.getByRole("button", { name: /等了很久/u }));
  fireEvent.click(await screen.findByRole("button", { name: "重试生成" }));
  await waitFor(/** 状态恢复不限。 */ (): void => { expect(status).toHaveValue(""); });
  expect(screen.getByLabelText("回复草稿")).toHaveValue(updated.draft);
  const query = new URL(String(api.mock.calls.at(-1)?.[0]), "http://local.test").searchParams;
  expect(query.has("status")).toBe(false);
  expect(query.get("source")).toBe("internal_feedback");
  expect(query.get("days")).toBe("7");
});

/** 桌面左右两栏可以同时操作。写入防抖窗口内也不能提交列表里的旧稿。 */
it("批量勾选后在默认详情手改，立刻撤下采用和跳过，撤回文字不恢复旧勾选", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 同时渲染审核列表和手稿。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const api = respond(list([base]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  const editor = await screen.findByLabelText("回复草稿");
  click("批量处理");
  const select = screen.getByLabelText("选择第 1 条反馈");
  fireEvent.click(select);
  expect(screen.getByRole("button", { name: "采用所选 (1)" })).toBeEnabled();
  fireEvent.change(editor, { target: { value: "刚刚补写的手稿。" } });
  expect(select).toBeDisabled();
  expect(select).not.toBeChecked();
  expect(screen.queryByRole("button", { name: /采用所选|无需回复 \(/u })).toBeNull();
  fireEvent.change(editor, { target: { value: base.draft } });
  expect(select).toBeEnabled();
  expect(select).not.toBeChecked();
  expect(api).toHaveBeenCalledOnce();
});

/** 切换详情补存失败后，刷新列表和重新挂载均不能放行该原评的旧稿。 */
it("切到别条并刷新后仍隔离未同步手稿，重新打开核对新版才能再选", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 未主动选择时第一条即为编辑区。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const other = { ...base, id: "other", review: { ...base.review, id: "other-review", text: "上菜很快。" } };
  const server = { ...base, draft: "另一窗口生成的新版。", ...reviewedVersion(4, 2) };
  const api = respond(list([base, other]), Response.json({ task: other }),
    Response.json({ error: "保存失败" }, { status: 503 }), list([server, other]), list([other, server]), Response.json({ task: server }));
  const view = render(<B2Workspace shop={shop} shops={[shop]} />);
  const local = "商家在当前标签页的编辑。";
  const editor = await screen.findByLabelText("回复草稿");
  click("批量处理");
  fireEvent.click(screen.getByLabelText("选择第 1 条反馈"));
  fireEvent.click(screen.getByLabelText("选择第 2 条反馈"));
  fireEvent.change(editor, { target: { value: local } });
  expect(screen.getByLabelText("选择第 2 条反馈")).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: /上菜很快/u }));
  await waitFor(/** 等待旧任务卸载补存。 */ (): void => { expect(api).toHaveBeenCalledTimes(3); });
  expect(api.mock.calls[2][1]?.method).toBe("PATCH");
  click("刷新评价列表");
  await waitFor(/** 后台版本已经更新，但本标签页的手稿尚在。 */ (): void => {
    expect(screen.getByLabelText("选择第 2 条反馈")).toBeEnabled();
  });
  expect(screen.getByLabelText("选择第 1 条反馈")).toBeDisabled();
  view.unmount();
  render(<B2Workspace shop={shop} shops={[shop]} />);
  await screen.findByLabelText("回复草稿");
  click("批量处理");
  const select = screen.getByLabelText("选择第 2 条反馈");
  expect(select).toBeDisabled();
  expect(select).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: /等了很久/u }));
  expect(await screen.findByLabelText("你的编辑")).toHaveValue(local);
  click("使用服务器新版");
  expect(screen.getByLabelText("回复草稿")).toHaveValue(server.draft);
  expect(select).toBeEnabled();
  expect(select).not.toBeChecked();
});

/** 默认首项在首次输入后应与显式点开的详情一致。 */
it("桌面首条填写改写要求后新投诉排到前面，仍保留当前输入和对应原评", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 模拟宽屏分栏。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  respond(list([base]), list([flagged, base]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  const input = await screen.findByLabelText("补充或修改要求");
  fireEvent.change(input, { target: { value: "说明那天上菜慢的原因" } });
  click("刷新评价列表");
  await screen.findByText("2 / 2");
  expect(screen.getByLabelText("补充或修改要求")).toHaveValue("说明那天上菜慢的原因");
  expect(screen.getByLabelText("回复草稿")).toHaveValue(base.draft);
});

/** 关闭详情时补存成功，列表再读到同文版本即可取消暂停，不得重新勾选。 */
it("切换后补存成功的空稿重新允许起草，旧版勾选保持清空", async (): Promise<void> => {
  vi.stubGlobal("matchMedia", /** 模拟桌面分栏。 */ () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const saved = { ...undrafted, revision: base.revision + 1, draftVersion: base.draftVersion + 1 };
  const api = respond(list([base, flagged]), Response.json({ task: flagged }), Response.json({ task: saved }), list([saved, flagged]));
  render(<B2Workspace shop={shop} shops={[shop]} />);
  const editor = await screen.findByLabelText("回复草稿");
  click("批量处理");
  const select = screen.getByLabelText("选择第 1 条反馈");
  fireEvent.click(select);
  fireEvent.change(editor, { target: { value: "" } });
  expect(select).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /扫码后扣了两次款/u }));
  await waitFor(/** 旧详情卸载时完成补存。 */ (): void => { expect(api).toHaveBeenCalledTimes(3); });
  click("刷新评价列表");
  await waitFor(/** 已有明确保存结果，商家可重新选择。 */ (): void => { expect(select).toBeEnabled(); });
  expect(select).not.toBeChecked();
  expect(select).toHaveAccessibleDescription("仅可批量起草");
});
