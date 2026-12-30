/**
 * B2 自动起草、列表审核、编辑与跨设备恢复的浏览器回归。
 * 使用隔离门店数据库；成功生成仅替代模型边界，真实生成质量单独验收。
 */
import { randomUUID } from "node:crypto";
import type { BrowserContext, Response, TestInfo } from "@playwright/test";
import { expect, test, type APIRequestContext, type Locator, type Page, type Request } from "./fixtures";
import type { ShopConfig } from "../src/domain/shops";
import { b2SendMessageSchema, type B2Message, type B2SendMessage, type B2Task, type B2Workspace } from "../src/domain/b2/schema";
import { reviewReady } from "../test/fixtures/review";

/** 使用实际门店接口为当前经营者准备可提交内部反馈的门店。 */
async function createShop(request: APIRequestContext, autoDraft = false): Promise<ShopConfig> {
  const created = await request.post("/api/merchant/shops", { data: {
    name: "B2验收门店-" + randomUUID().slice(0, 6), category: "restaurant",
  } });
  expect(created.status()).toBe(201);
  const { shop }: { shop: ShopConfig } = await created.json();
  const saved = await request.put("/api/merchant/shops/" + shop.merchant.id, {
    data: reviewReady({ ...shop, status: "active", enabledApps: ["a1"] }),
  });
  expect(saved.status()).toBe(200);
  if (!autoDraft) {
    const preferences = await request.put("/api/b2/preferences", { data: {
      shopId: shop.merchant.id, autoDraft: false, voice: "", examples: [], version: 0,
    } });
    expect(preferences.status()).toBe(200);
  }
  return (await saved.json()).shop;
}

/** 同一 visit 是顾客反馈的稳定标识，业务层不能用数组序号代替。 */
async function addFeedback(request: APIRequestContext, shop: ShopConfig, score = 2, customText?: string) {
  const feedbackId = randomUUID();
  const text = customText ?? (score < 3 ? "菜品口味不错，但等了四十分钟，催了两次才上菜。" : "座位舒适，服务也很耐心。");
  const result = await request.post("/api/shop-visits/" + shop.cards[0].cardId, { data: {
    visitId: feedbackId, feedback: { score, text, itemId: null,
      tagIds: score < 3 ? [] : [shop.facts.find(fact => fact.enabled && fact.itemId === null)!.id] },
  } });
  expect(result.status()).toBe(200);
  return { feedbackId, text };
}

async function workspace(request: APIRequestContext, shopId: string): Promise<B2Workspace> {
  const response = await request.get("/api/b2/workspace?shop=" + shopId);
  expect(response.status()).toBe(200);
  return response.json();
}

/** 将列表筛选与批量选择、偏好抽屉中的同名星级区分开。 */
function scoreFilter(page: Page) {
  const group = page.getByRole("group", { name: "评价星级", exact: true });
  return {
    group,
    option: (name: string) => group.getByRole("checkbox", { name, exact: true }),
    checked: group.getByRole("checkbox", { checked: true }),
    all: page.getByRole("button", { name: "全部", exact: true }),
    clear: page.getByRole("button", { name: "清空", exact: true }),
    restore: page.getByRole("button", { name: "恢复偏好", exact: true }),
  };
}

async function createTask(request: APIRequestContext, shopId: string, feedbackId: string): Promise<B2Task> {
  const response = await request.post("/api/b2/tasks", { data: { shopId, feedbackId, mode: "feedback" } });
  expect([200, 201]).toContain(response.status());
  return (await response.json()).task;
}

/** 经详情请求、回环供应商和正式审校写回准备可批量决定的任务。 */
async function reviewedReply(request: APIRequestContext, task: B2Task): Promise<B2Task> {
  const response = await request.post("/api/b2/tasks/" + task.id + "/messages", {
    data: { action: "draft", revision: task.revision },
  });
  expect(response.status(), await response.text()).toBe(200);
  const { task: reviewed }: { task: B2Task } = await response.json();
  expect(reviewed.reviewedDraft).toMatchObject({ draftVersion: reviewed.draftVersion, revision: reviewed.revision });
  return reviewed;
}

async function currentTask(request: APIRequestContext, taskId: string): Promise<B2Task> {
  const response = await request.get("/api/b2/tasks/" + taskId);
  expect(response.status()).toBe(200);
  return (await response.json()).task;
}

async function patchTask(request: APIRequestContext, task: B2Task, patch: Record<string, unknown>): Promise<B2Task> {
  const response = await request.patch("/api/b2/tasks/" + task.id, { data: { revision: task.revision, ...patch } });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).task;
}

/** 只观察浏览器提交的起草、改写与重试请求，生成和落库走实际服务。 */
function replyRequests(page: Page): B2SendMessage[] {
  const requests: B2SendMessage[] = [];
  page.on("request", /** 严格解析详情接口的动作，拒绝用按钮文案冒充商家输入。 */ (request: Request): void => {
    if (request.method() === "POST" && /\/api\/b2\/tasks\/[^/]+\/messages$/.test(request.url())) {
      requests.push(b2SendMessageSchema.parse(request.postDataJSON()));
    }
  });
  return requests;
}

/** 在触发输入或点击前监听指定任务的真实写回，确认保存状态及提交的正文。 */
async function expectDraftSave(page: Page, id: string, draft: string, status: 200 | 409 = 200): Promise<void> {
  const result = await page.waitForResponse(/** 排除同一任务的读取和其他任务的写入。 */ (response: Response): boolean =>
    response.url().endsWith("/api/b2/tasks/" + id) && response.request().method() === "PATCH");
  expect(result.request().postDataJSON()).toMatchObject({ action: "save_draft", draft });
  expect(result.status()).toBe(status);
}

/** 读取当前页面的系统剪贴板，确认异步复制完成且内容属于指定版本。 */
async function expectClipboard(page: Page, draft: string): Promise<void> {
  await expect.poll(/** 等待浏览器写入。 */ (): Promise<string> =>
    page.evaluate(/** 在活动标签页读取实际正文。 */ (): Promise<string> => navigator.clipboard.readText())).toBe(draft);
}

/** 给同一条催菜反馈准备正式手写稿，返回两个标签页可以共同打开的起始版本。 */
async function savedReply(request: APIRequestContext): Promise<B2Task> {
  const shop = await createShop(request);
  const { feedbackId } = await addFeedback(request, shop);
  const task = await createTask(request, shop.merchant.id, feedbackId);
  return patchTask(request, task, { action: "save_draft", draft: "这次上菜让你等了这么久，实在不好意思，也谢谢你愿意告诉我们。" });
}

/** 桌面侧栏与手机菜单均由现有工作台提供。 */
async function expectNavigation(page: Page) {
  const toggle = page.getByRole("button", { name: "打开工作台导航" });
  if (await toggle.isVisible()) await toggle.click();
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  await expect(nav.getByRole("link")).toHaveCount(11);
  await expect(nav.getByRole("link", { name: "评价回复", exact: true })).toBeVisible();
  if (await toggle.isVisible()) await page.keyboard.press("Escape");
}

/** 窄屏回到列表，桌面始终保留列表。 */
async function showQueue(page: Page): Promise<void> {
  if (page.viewportSize()!.width <= 825) await page.getByRole("button", { name: "列表", exact: true }).click();
  await expect(page.getByRole("region", { name: "评价处理列表" })).toBeVisible();
}

test("清除浏览器凭据后须重新登录，恢复已有门店、回复草稿和工作台导航", async ({ page, context, merchant }) => {
  const shop = await createShop(page.request);
  const { feedbackId } = await addFeedback(page.request, shop);
  const task = await createTask(page.request, shop.merchant.id, feedbackId);
  const draft = "已保存的回复草稿可在新的浏览器会话中继续处理。";
  await patchTask(page.request, task, { action: "save_draft", draft });
  await context.clearCookies();
  const path = "/agents/review-reply?shop=" + shop.merchant.id + "&task=" + task.id;
  await page.goto(path);
  await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("next") === path);
  await page.locator('input[name="username"]').fill(merchant.credentials.username);
  await page.locator('input[name="password"]').fill(merchant.credentials.password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(draft);
  expect((await workspace(page.request, shop.merchant.id)).currentShop?.id).toBe(shop.merchant.id);
  await showQueue(page);
  await expect(page.getByRole("heading", { name: /评价回复/, level: 1 })).toBeVisible();
  await expectNavigation(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test("真实反馈一次起草即可复制，人工编辑复制当前正文并自动保存",
  /** 从反馈入口发起真实起草，对照剪贴板和服务端正文验证改稿与刷新恢复。 */
  async ({ page, context }: { page: Page; context: BrowserContext }, info: TestInfo): Promise<void> => {
  const shop = await createShop(page.request);
  const feedback = await addFeedback(page.request, shop);
  const requests = replyRequests(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/merchant/reviews?shop=" + shop.merchant.id + "&type=internal");
  await page.getByRole("link", { name: "起草回复", exact: true }).first().click();
  await expect(page).toHaveURL(/\/agents\/review-reply/);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  const copy = page.getByRole("button", { name: "仅复制回复", exact: true });
  await expect(editor).toHaveValue(/\S/, { timeout: 15_000 });
  const generated = await editor.inputValue();
  expect(requests).toMatchObject([{ action: "draft" }]);
  await expect(copy).toBeEnabled();
  await expect(page.getByRole("button", { name: "确认当前版本", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存草稿", exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "允许采取的措施", exact: true })).toHaveCount(0);
  await expect(page.getByText("使用补偿", { exact: true })).toHaveCount(0);
  await copy.click();
  await expectClipboard(page, generated);

  const revised = "上菜让你等久了，不好意思，也谢谢你把情况告诉我们。";
  await editor.fill(revised);
  await copy.click();
  await expectClipboard(page, revised);
  await expect.poll(/** 等待手改正文同步到工作台。 */ async (): Promise<string | undefined> =>
    (await workspace(page.request, shop.merchant.id)).tasks[0]?.draft).toBe(revised);
  const first = (await workspace(page.request, shop.merchant.id)).tasks[0];
  expect(first.review.id).toBe(feedback.feedbackId);
  expect(first.copiedAt).toBeTruthy();
  expect(first.manuallyRepliedAt).toBeNull();
  expect(first.handlingStatus).toBe("pending");

  const autosaved = revised + " 这次影响你吃饭了。";
  await editor.fill(autosaved);
  await expect.poll(/** 等待防抖保存完成。 */ async (): Promise<string> => (await currentTask(page.request, first.id)).draft).toBe(autosaved);
  await page.reload();
  await expect(editor).toHaveValue(autosaved);
  await expect(copy).toBeEnabled();
  expect(requests).toHaveLength(1);
  await showQueue(page);
  await page.getByRole("button", { name: "门店回复偏好", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "自动起草回复" })).not.toBeChecked();
  await page.getByRole("textbox", { name: "回复语气", exact: true }).fill("自然、简洁，像店主本人说话。");
  await page.getByRole("button", { name: "保存回复偏好", exact: true }).click();
  await page.getByRole("article").getByRole("button").click();
  await expect(copy).toBeEnabled();
  await expect(editor).toHaveValue(autosaved);
  await showQueue(page);
  await expect(page.getByRole("heading", { name: /评价回复/, level: 1 })).toBeVisible();
  await expectNavigation(page);
  expect(await page.evaluate(/** 读取文档宽度以检查横向溢出。 */ (): number => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath("workspace.png"), fullPage: true, scale: "css" });
});

test("快捷改写按动作提交，撤销恢复手写稿且不伪造商家原话",
  /** 通过编辑器完成两次改写，核对中间撤销的服务端正文及最终消息历史。 */
  async ({ page }: { page: Page }, info: TestInfo): Promise<void> => {
  const task = await savedReply(page.request);
  const requests = replyRequests(page);
  await page.goto("/agents/review-reply?shop=" + task.shopId + "&task=" + task.id);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  const undo = page.getByRole("button", { name: "撤销改写", exact: true });
  await page.getByRole("button", { name: "简短一些", exact: true }).click();
  await expect(undo).toBeEnabled();
  const revised = await currentTask(page.request, task.id);
  expect(revised.draft).not.toBe(task.draft);
  await expect(editor).toHaveValue(revised.draft);
  await page.screenshot({ path: info.outputPath("reply-rewritten.png"), scale: "css" });
  await Promise.all([expectDraftSave(page, task.id, task.draft), undo.click()]);
  await expect(editor).toHaveValue(task.draft);
  expect((await currentTask(page.request, task.id)).draft).toBe(task.draft);
  await expect(undo).toHaveCount(0);
  await page.getByRole("button", { name: "换个说法", exact: true }).click();
  await expect(undo).toBeEnabled();
  expect(requests).toMatchObject([{ action: "revise", shortcut: "shorten" }, { action: "revise", shortcut: "rephrase" }]);
  const result = await currentTask(page.request, task.id);
  await expect(editor).toHaveValue(result.draft);
  expect(result.messages).not.toContainEqual(expect.objectContaining({ role: "user" }));
  await expect(page.getByRole("textbox", { name: "补充或修改要求", exact: true })).toHaveValue("");
});

test("双标签页冲突时可复制、重开并合并，二次冲突须再次核对，也能放弃本地稿",
  /** 同一账号的两个真实页面轮流写入，核实冲突期间的本地暂存与服务端正文各自独立。 */
  async ({ page, context }: { page: Page; context: BrowserContext }, info: TestInfo): Promise<void> => {
  const task = await savedReply(page.request);
  const url = "/agents/review-reply?shop=" + task.shopId + "&task=" + task.id;
  const peer = await context.newPage();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await Promise.all([page.goto(url), peer.goto(url)]);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  const other = peer.getByRole("textbox", { name: "回复草稿", exact: true });
  await expect(editor).toHaveValue(task.draft);
  await expect(other).toHaveValue(task.draft);

  const remote = "等了四十分钟才上菜，实在抱歉。";
  const local = "还让你催了两次菜，对不起。";
  await Promise.all([expectDraftSave(peer, task.id, remote), other.fill(remote)]);
  await page.bringToFront();
  await Promise.all([expectDraftSave(page, task.id, local, 409), editor.fill(local)]);
  const mine = page.getByRole("textbox", { name: "你的编辑", exact: true });
  const server = page.getByRole("region", { name: "服务器新版" });
  const save = page.getByRole("button", { name: "保存我的编辑" });
  await expect(mine).toHaveValue(local);
  await expect(server).toContainText(remote);
  await expect(save).toBeEnabled();
  await expect(page.getByRole("button", { name: /^(简短一些|采用此条|采用并复制|我已回复)$/ }).and(page.locator(":enabled"))).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("reply-conflict.png"), scale: "css" });
  await page.getByRole("button", { name: "复制我的编辑" }).click();
  await expectClipboard(page, local);
  await showQueue(page);
  await page.getByRole("article").getByRole("button").click();
  await expect(mine).toHaveValue(local);
  await page.reload();
  await expect(mine).toHaveValue(local);
  await expect(server).toContainText(remote);
  expect(await currentTask(page.request, task.id)).toMatchObject({ draft: remote, copiedAt: null });

  const merged = "让你等了四十分钟，还催了两次菜，实在抱歉。";
  const updated = remote + "谢谢你喜欢菜的口味。";
  await mine.fill(merged);
  await Promise.all([expectDraftSave(peer, task.id, updated), other.fill(updated)]);
  await Promise.all([expectDraftSave(page, task.id, merged, 409), save.click()]);
  await expect(server).toContainText(updated);
  await expect(mine).toHaveValue(merged);
  const finalDraft = merged + "也谢谢你对菜品口味的肯定。";
  await mine.fill(finalDraft);
  await Promise.all([expectDraftSave(page, task.id, finalDraft), save.click()]);
  await expect(editor).toHaveValue(finalDraft);
  const saved = await currentTask(page.request, task.id);
  expect(saved.draft).toBe(finalDraft);

  await Promise.all([expectDraftSave(peer, task.id, remote, 409), other.fill(remote)]);
  await expect(peer.getByRole("region", { name: "服务器新版" })).toContainText(finalDraft);
  await peer.getByRole("button", { name: "使用服务器新版" }).click();
  await expect(other).toHaveValue(finalDraft);
  await peer.reload();
  await expect(other).toHaveValue(finalDraft);
  expect((await currentTask(page.request, task.id)).revision).toBe(saved.revision);
  await peer.close();
});

test("离线编辑保留本地正文，恢复连接先读取原稿，确认未写入后再保存",
  /** 断开真实浏览器网络，确认恢复步骤不会在商家重试前覆盖正式稿。 */
  async ({ page, context }: { page: Page; context: BrowserContext }, info: TestInfo): Promise<void> => {
  const task = await savedReply(page.request);
  await page.goto("/agents/review-reply?shop=" + task.shopId + "&task=" + task.id);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  const read = page.getByRole("button", { name: "重新读取", exact: true });
  const save = page.getByRole("button", { name: "重新保存", exact: true });
  const draft = "上菜慢，耽误你吃饭了，真不好意思。";
  await expect(editor).toHaveValue(task.draft);
  await context.setOffline(true);
  try {
    await editor.fill(draft);
    await expect(read).toBeEnabled();
    await expect(save).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("reply-offline.png"), scale: "css" });
  } finally { await context.setOffline(false); }
  await read.click();
  await expect(save).toBeEnabled();
  expect((await currentTask(page.request, task.id)).revision).toBe(task.revision);
  await Promise.all([expectDraftSave(page, task.id, draft), save.click()]);
  await expect(editor).toHaveValue(draft);
  expect((await currentTask(page.request, task.id)).draft).toBe(draft);
  await page.reload();
  await expect(editor).toHaveValue(draft);
});

test("不打开工作台即可自动起草，列表可选、撤销并批量审核，敏感反馈需逐条确认", async ({ page }) => {
  const shop = await createShop(page.request, true);
  const shopId = shop.merchant.id;
  for (const text of ["等了半小时才上菜。", "桌上没有纸巾。", "餐里还有辣油。", "扫码时被重复扣款。"]) {
    await addFeedback(page.request, shop, 2, text);
  }
  await expect.poll(/** 检查独立后台执行器的结果。 */ async () =>
    (await workspace(page.request, shopId)).tasks.filter(task => task.draftVersion === 1).length, { timeout: 35000 }).toBe(4);
  await page.goto("/agents/review-reply?shop=" + shopId);
  const rows = page.getByRole("article", { name: /条反馈/ });
  const risk = rows.filter({ hasText: "重复扣款" });
  const selectAll = page.getByRole("checkbox", { name: "全选本页可批量处理的反馈" });
  await expect(rows).toHaveCount(4);
  await expect(page.getByText("场景预演")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "回复草稿" })).toHaveCount(0);
  await expect(risk).toContainText("需核实款项");
  await expect(risk.getByRole("button", { name: "去核实" })).toBeVisible();
  await expect(risk.getByRole("button", { name: /采用|无需回复/ })).toHaveCount(0);
  await expect(rows.getByRole("checkbox")).toHaveCount(0);
  await page.getByRole("button", { name: "批量处理", exact: true }).click();
  await expect(risk.getByRole("checkbox")).toBeDisabled();
  await expect(page.getByRole("button", { name: /采用|批量起草/ })).toHaveCount(0);
  await rows.filter({ hasText: "桌上没有纸巾" }).getByRole("checkbox").check();
  await expect(page.getByRole("button", { name: /采用所选.*1/ })).toBeEnabled();
  await page.getByRole("button", { name: "无需回复 (1)", exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(rows).toHaveCount(4);
  await selectAll.check();
  await page.getByRole("button", { name: "采用所选 (3)" }).click();
  await expect(rows).toHaveCount(1);
  await expect(risk).toBeVisible();
  await page.getByRole("button", { name: "历史记录" }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.getByRole("checkbox")).toHaveCount(0);
  await expect(rows.getByText("已采用", { exact: true })).toHaveCount(3);
  await rows.first().getByRole("button", { name: "移回待处理" }).click();
  await expect(rows).toHaveCount(2);
  await page.getByRole("button", { name: "待处理", exact: true }).click();
  await expect(page.getByRole("button", { name: "待处理 2" })).toBeVisible();
  await risk.getByRole("button", { name: "去核实" }).click();
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  await editor.fill("收到您的反馈，扣款情况还需核对。");
  await page.getByRole("button", { name: "采用此条" }).click();
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: "历史记录" }).click();
  await expect(risk).toContainText("扣款情况还需核对");
  const history = await page.request.get("/api/b2/workspace?shop=" + shopId + "&tab=history");
  const data: B2Workspace = await history.json();
  expect(data.tasks).toHaveLength(3);
  for (const task of data.tasks) {
    expect(task.decision?.draft).toBe(task.draft);
    expect(task.manuallyRepliedAt).toBeNull();
    expect(task.handlingStatus).toBe("pending");
  }
});

test("改写失败保留旧稿与原话，刷新后按请求重试且不重复追加原话",
  /** 由回环供应商触发故障，核对输入框、失败回执、重试凭证及持久历史。 */
  async ({ page }: { page: Page }): Promise<void> => {
  const task = await savedReply(page.request);
  const { draft } = task;
  const requests = replyRequests(page);
  await page.goto("/agents/review-reply?shop=" + task.shopId + "&task=" + task.id);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  const input = page.getByRole("textbox", { name: "补充或修改要求", exact: true });
  const retry = page.getByRole("button", { name: "重试生成" });
  const message = "语气再温和一点。";
  await input.fill(message);
  await page.getByRole("button", { name: "发送修改要求", exact: true }).click();
  await expect(retry).toBeEnabled({ timeout: 15_000 });
  await expect(input).toHaveValue("");
  await expect(editor).toHaveValue(draft);
  await expect(editor).toBeEditable();
  await expect(page.getByRole("button", { name: "仅复制回复", exact: true })).toBeEnabled();
  const failed = await currentTask(page.request, task.id);
  expect(failed.runError).toBeTruthy();
  expect(failed.request).toMatchObject({ action: "revise", id: expect.any(String) });
  expect(failed.messages).toContainEqual(expect.objectContaining({ kind: "error" }));
  await page.reload();
  await expect(editor).toHaveValue(draft);
  await expect(page.getByRole("alert").filter({ has: retry })).toContainText(message);
  await Promise.all([page.waitForResponse("**/api/b2/tasks/" + task.id + "/messages"), retry.click()]);
  await expect(retry).toBeEnabled();
  expect(requests).toEqual([
    { action: "revise", revision: task.revision, message },
    { action: "retry", revision: failed.revision, requestId: failed.request?.id },
  ]);
  const retried = await currentTask(page.request, task.id);
  expect(retried.request).toEqual(failed.request);
  const users = retried.messages.filter(/** 按角色核实重试未额外写入按钮文案。 */ (entry: B2Message): boolean => entry.role === "user");
  expect(users).toMatchObject([{ source: "merchant", content: message }]);
  await expect(editor).toHaveValue(draft);
  await showQueue(page);
  const row = page.getByRole("article", { name: "第 1 条反馈" });
  await expect(row).toContainText("改写失败");
  await expect(row.getByRole("button", { name: "采用", exact: true })).toHaveCount(0);
});

test("真实反馈幂等、顾客确认的整理稿可回复和跨设备继续处理", async ({ page, browser, baseURL, signIn }) => {
  const shop = await createShop(page.request);
  const internal = await addFeedback(page.request, shop);
  const confirmed = await addFeedback(page.request, shop, 4);
  const first = await createTask(page.request, shop.merchant.id, internal.feedbackId);
  const second = await createTask(page.request, shop.merchant.id, internal.feedbackId);
  expect(second.id).toBe(first.id);
  const current = await workspace(page.request, shop.merchant.id);
  expect(current.feedbacks.map(review => review.id)).toEqual([confirmed.feedbackId, internal.feedbackId]);
  const confirmedTask = await createTask(page.request, shop.merchant.id, confirmed.feedbackId);
  expect(confirmedTask.review).toMatchObject({ score: 4, contentKind: "assisted", text: confirmed.text });
  const other = await browser.newContext({ baseURL });
  try {
    expect((await other.request.get("/api/b2/tasks/" + first.id)).status()).toBe(401);
    await signIn(other.request);
    const otherShop = await createShop(other.request);
    expect((await currentTask(other.request, first.id)).id).toBe(first.id);
    expect((await workspace(other.request, shop.merchant.id)).currentShop?.id).toBe(shop.merchant.id);
    expect((await createTask(other.request, shop.merchant.id, internal.feedbackId)).id).toBe(first.id);
    const wrongStore = await other.request.post("/api/b2/tasks", {
      data: { shopId: otherShop.merchant.id, feedbackId: internal.feedbackId, mode: "feedback" },
    });
    expect(wrongStore.status()).toBe(404);
  } finally { await other.close(); }
});

test("复制无需确认但绑定正文版本，旧请求不能覆盖新稿或登记已回复", async ({ page }) => {
  const shop = await createShop(page.request);
  const { feedbackId } = await addFeedback(page.request, shop);
  let task = await createTask(page.request, shop.merchant.id, feedbackId);
  const original = task;
  task = await patchTask(page.request, task, { action: "save_draft", draft: "让你等了这么久，不好意思。" });
  const stale = await page.request.patch("/api/b2/tasks/" + task.id, { data: { revision: original.revision, action: "save_draft", draft: "旧稿覆盖" } });
  expect(stale.status()).toBe(409);
  task = await patchTask(page.request, task, { action: "copied", draftVersion: task.draftVersion });
  expect(task.copiedAt).toBeTruthy();
  expect(task.manuallyRepliedAt).toBeNull();
  expect(task.handlingStatus).toBe("pending");
  const copiedVersion = task.draftVersion;
  task = await patchTask(page.request, task, { action: "save_draft", draft: "上菜让你等久了，抱歉。" });
  const wrongVersion = await page.request.patch("/api/b2/tasks/" + task.id, {
    data: { revision: task.revision, action: "copied", draftVersion: copiedVersion },
  });
  expect(wrongVersion.status()).toBe(409);
  task = await patchTask(page.request, task, { action: "set_handling", handlingStatus: "in_progress", handlingNote: "交店长继续核对。" });
  expect(task.handlingStatus).toBe("in_progress");
  expect(task.manuallyRepliedAt).toBeNull();
});

test("上一条反馈迟到的改写结果不会覆盖当前已切换的任务", async ({ page }) => {
  const shop = await createShop(page.request);
  const firstFeedback = await addFeedback(page.request, shop, 2, "结账排队太久了。");
  const secondFeedback = await addFeedback(page.request, shop, 2, "包间现场太吵了。");
  const first = await createTask(page.request, shop.merchant.id, firstFeedback.feedbackId);
  const second = await createTask(page.request, shop.merchant.id, secondFeedback.feedbackId);
  await patchTask(page.request, first, { action: "save_draft", draft: "让你结账等久了，不好意思。" });
  const secondDraft = "包间有些吵，影响你们聊天了，不好意思。";
  await patchTask(page.request, second, { action: "save_draft", draft: secondDraft });

  let started!: () => void, release!: () => void, finished!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  const releaseResponse = new Promise<void>(resolve => { release = resolve; });
  const requestFinished = new Promise<void>(resolve => { finished = resolve; });
  await page.route("**/api/b2/tasks/" + first.id + "/messages", async route => {
    started();
    await releaseResponse;
    try {
      const current = await currentTask(page.request, first.id);
      const saved = await patchTask(page.request, current, { action: "save_draft", draft: "第一条反馈稍后完成的回复。" });
      await route.fulfill({ json: { task: saved } });
    } finally { finished(); }
  });
  await page.goto("/agents/review-reply?shop=" + shop.merchant.id + "&task=" + first.id);
  await page.getByRole("button", { name: "换个说法", exact: true }).click();
  await requestStarted;
  try {
    await showQueue(page);
    await page.getByRole("article").filter({ hasText: secondFeedback.text }).getByRole("button").click();
    await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(secondDraft);
  } finally { release(); }
  await requestFinished;
  await expect(page).toHaveURL(new RegExp("task=" + second.id));
  await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(secondDraft);
  expect((await currentTask(page.request, second.id)).draft).toBe(secondDraft);
});

test("长列表刷新保留可见评价，翻页清空勾选，末页移出后回到有效页",
  /** 使用已审校的两页真实任务验证刷新、翻页及批量撤销。 */
  async ({ page }: { page: Page }): Promise<void> => {
  const shop = await createShop(page.request);
  const shopId = shop.merchant.id;
  for (let index = 0; index < 21; index++) {
    const { feedbackId } = await addFeedback(page.request, shop, 2, "等了很久才上菜，第 " + index + " 份反馈。");
    const task = await createTask(page.request, shopId, feedbackId);
    await reviewedReply(page.request, task);
  }
  await page.goto("/agents/review-reply?shop=" + shopId);
  const all = page.getByRole("checkbox", { name: "全选本页可批量处理的反馈" });
  const rows = page.getByRole("article", { name: /条反馈/ });
  await expect(rows).toHaveCount(20);
  const anchor = rows.filter({ hasText: "第 10 份反馈" });
  await anchor.evaluate(/** 将基准行置于视口中心。 */ (element: Element): void =>
    element.scrollIntoView({ block: "center", behavior: "instant" }));
  /** 记录刷新前后同一行在视口内的纵坐标。 */
  const offset = (): Promise<number> => anchor.evaluate(/** 相对视口测量。 */ (element: Element): number => element.getBoundingClientRect().top);
  const before = await offset();
  // 在列表上方插入一条需核实的评价，刷新时不通过浏览器自动滚屏定位头部按钮。
  await addFeedback(page.request, shop, 5, "服务很好，需要核实重复扣款。");
  await page.getByRole("button", { name: "刷新评价列表" }).evaluate(/** 原位刷新列表。 */ (button: HTMLButtonElement): void => button.click());
  await expect(rows.first()).toContainText("重复扣款");
  await expect.poll(/** 待列表重新定位。 */ async (): Promise<number> => Math.abs(await offset() - before)).toBeLessThan(15);
  await page.getByRole("button", { name: "批量处理", exact: true }).click();
  await rows.last().getByRole("checkbox").check();
  await expect(page.getByRole("button", { name: /采用所选.*1/ })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "下一页" }).click();
  await expect(rows).toHaveCount(2);
  await expect(all).not.toBeChecked();
  await all.check();
  await page.getByRole("button", { name: "采用所选 (2)" }).click();
  await expect(rows).toHaveCount(20);
  await expect(all).not.toBeChecked();
  await expect(page.getByRole("button", { name: "下一页" })).toHaveCount(0);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.getByRole("button", { name: "下一页" })).toBeEnabled();
});

test("关闭自动起草时默认全选，收窄星级清空批量勾选，五星评价可单独登记实际回复", async ({ page }) => {
  const shop = await createShop(page.request);
  for (const score of [1, 2, 3, 4, 5]) await addFeedback(page.request, shop, score, "本次体验记录 " + score);
  await page.goto("/agents/review-reply?shop=" + shop.merchant.id);
  const reviews = page.getByRole("article", { name: /条反馈/ });
  const scores = scoreFilter(page);
  await expect(reviews).toHaveCount(5);
  await expect(scores.checked).toHaveCount(6);
  await expect(scores.restore).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "评价星级" })).toHaveCount(0);
  await expect(page.getByLabel("评价来源")).toHaveCount(0);
  await expect(page.getByLabel("回复状态")).toHaveCount(0);
  await expect(page.getByLabel("需重点关注")).toHaveCount(0);
  await expect(reviews.getByRole("checkbox")).toHaveCount(0);
  await page.getByRole("button", { name: "批量处理", exact: true }).click();
  await expect(reviews.getByRole("checkbox")).toHaveCount(5);
  await page.getByRole("checkbox", { name: "全选本页可批量处理的反馈" }).check();
  await expect(page.getByRole("button", { name: "批量起草 (5)" })).toBeEnabled();
  for (const label of ["1 星", "2 星", "3 星", "4 星", "无评分"]) await scores.option(label).click();
  await expect(scores.checked).toHaveCount(1);
  await expect(scores.option("5 星")).toBeChecked();
  await expect(reviews).toHaveCount(1);
  await expect(reviews.getByRole("checkbox")).not.toBeChecked();
  await expect(reviews).toContainText("本次体验记录 5");
  await page.getByRole("button", { name: "退出批量", exact: true }).click();
  const batch = page.waitForResponse(response => response.url().endsWith("/api/b2/batch") && response.request().method() === "POST");
  await reviews.getByRole("button", { name: "起草回复", exact: true }).click();
  expect((await batch).request().postDataJSON().items).toHaveLength(1);
  await expect(reviews.getByText("拟回复")).toBeVisible({ timeout: 18_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const saved = await workspace(page.request, shop.merchant.id);
  expect(saved.tasks).toHaveLength(1);
  expect(saved.tasks[0].draftVersion).toBe(1);
  await reviews.getByRole("button").click();
  await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(saved.tasks[0].draft);
  await expect(page.getByRole("button", { name: /复制并查看|评价管理/ })).toHaveCount(0);
  await page.getByRole("button", { name: "登记已人工回复" }).click();
  await expect(page.getByText("已登记人工回复。")).toBeVisible();
  await showQueue(page);
  await page.getByRole("button", { name: "历史记录" }).click();
  await expect(scores.checked).toHaveCount(6);
  await expect(scores.restore).toHaveCount(0);
  await expect(reviews).toHaveCount(1);
  await expect(reviews).toContainText("已人工回复");
  await scores.option("5 星").click();
  await expect(reviews).toHaveCount(0);
  await expect(scores.restore).toHaveCount(0);
  await page.getByRole("button", { name: "待处理", exact: true }).click();
  await expect(scores.checked).toHaveCount(1);
  await expect(scores.option("5 星")).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test("默认跟随非连续星级偏好，范围外草稿可达，手动多选保留至恢复偏好或切店", async ({ page }, info) => {
  const shop = await createShop(page.request);
  const other = await createShop(page.request, true);
  const id = shop.merchant.id;
  const path = "/agents/review-reply?shop=" + id;
  const outside = await addFeedback(page.request, shop, 5, "服务很好，希望提前告知等候时长。");
  const task = await createTask(page.request, id, outside.feedbackId);
  await patchTask(page.request, task, { action: "save_draft", draft: "谢谢您的提醒，等候时长确实需要说清楚。" });
  await addFeedback(page.request, shop, 1, "预约排队时间太长。");
  await addFeedback(page.request, shop, 2, "没找到停车场。");
  await addFeedback(page.request, shop, 3, "等位区没有饮用水。");
  await addFeedback(page.request, other, 4, "本次体验挺好。");
  await page.goto(path);
  const rows = page.getByRole("article", { name: /条反馈/ });
  const scores = scoreFilter(page);
  const more = page.getByRole("button", { name: /其他星级.*待审核/ });
  const prefs = page.getByRole("button", { name: "门店回复偏好" });
  const dialog = page.getByRole("dialog", { name: "门店回复偏好" });
  await expect(rows).toHaveCount(4);
  await prefs.click();
  await dialog.getByLabel("自动起草回复").check();
  const autoScores = dialog.getByRole("group", { name: "自动起草星级" });
  await expect(autoScores.getByRole("checkbox")).toHaveCount(5);
  await expect(autoScores.getByRole("checkbox", { name: "无评分" })).toHaveCount(0);
  await dialog.getByLabel("2 星").uncheck();
  await dialog.getByRole("button", { name: "保存回复偏好" }).click();
  await expect(rows).toHaveCount(2);
  await expect(scores.checked).toHaveCount(2);
  await expect(scores.option("1 星")).toBeChecked();
  await expect(scores.option("3 星")).toBeChecked();
  await expect(scores.restore).toHaveCount(0);
  await expect(rows.filter({ hasText: "预约排队时间太长" })).toBeVisible();
  await expect(rows.filter({ hasText: "没有饮用水" })).toBeVisible();
  await expect(more).toContainText("1");
  await page.screenshot({ path: info.outputPath("preference-scope.png") });
  await more.click();
  await expect(scores.group).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(outside.text);
  await page.getByRole("button", { name: "返回列表" }).click();
  await expect(scores.checked).toHaveCount(2);
  await expect(rows).toHaveCount(2);
  await page.goto(path + "&task=" + task.id);
  await expect(page.getByRole("dialog", { name: "反馈详情" })).toContainText(outside.text);
  await showQueue(page);
  await scores.option("3 星").click();
  await scores.option("5 星").click();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: outside.text })).toBeVisible();
  await expect(rows.filter({ hasText: "预约排队时间太长" })).toBeVisible();
  await expect(scores.restore).toBeVisible();
  await prefs.click();
  await expect(autoScores.getByRole("checkbox", { name: "3 星" })).toBeChecked();
  await expect(autoScores.getByRole("checkbox", { name: "5 星" })).not.toBeChecked();
  await dialog.getByLabel("1 星").uncheck();
  await dialog.getByRole("button", { name: "保存回复偏好" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "刷新评价列表" }).click();
  await expect(scores.checked).toHaveCount(2);
  await expect(scores.option("1 星")).toBeChecked();
  await expect(scores.option("5 星")).toBeChecked();
  await expect(rows.filter({ hasText: outside.text })).toBeVisible();
  await scores.restore.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("没有饮用水");
  await expect(scores.option("3 星")).toBeChecked();
  await expect(scores.restore).toHaveCount(0);
  expect((await workspace(page.request, id)).tasks).toHaveLength(1);
  await scores.all.click();
  await expect(rows).toHaveCount(4);
  await expect(scores.checked).toHaveCount(6);
  await page.getByLabel("回复门店").selectOption(other.merchant.id);
  await expect(page).toHaveURL(new RegExp("shop=" + other.merchant.id));
  await expect(scores.checked).toHaveCount(3);
  await expect(scores.restore).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await scores.all.click();
  await expect(rows).toContainText("本次体验挺好");
});

test("列表按优先级排列，行内审核检测旧版本，撤销和历史复制保留实际回复状态",
  /** 逐条处理未审校的手写稿和无稿原评，核对冲突、撤销与历史快照。 */
  async ({ page, context }: { page: Page; context: BrowserContext }, info: TestInfo): Promise<void> => {
  const shop = await createShop(page.request);
  const id = shop.merchant.id;
  const feedback = await addFeedback(page.request, shop, 5, "体验很舒适。");
  const created = await createTask(page.request, id, feedback.feedbackId);
  const first = await patchTask(page.request, created, { action: "save_draft", draft: "谢谢您的认可。" });
  await addFeedback(page.request, shop, 1, "能否核对这次的重复扣款？");
  const pending = await addFeedback(page.request, shop, 2, "建议门口加个指示牌。");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/agents/review-reply?shop=" + id);
  const rows = page.getByRole("article", { name: /条反馈/ });
  const row = rows.filter({ hasText: feedback.text });
  const adopt = row.getByRole("button", { name: "采用", exact: true });
  const undo = page.getByRole("button", { name: "撤销", exact: true });
  await expect(rows.first()).toContainText("需核实款项");
  await expect(rows.nth(1)).toContainText(first.draft);
  await expect(rows.last()).toContainText(pending.text);
  await expect(rows.getByRole("button", { name: /更多操作|查看回复/ })).toHaveCount(0);
  await expect(rows.getByRole("checkbox")).toHaveCount(0);
  await expect(row).toContainText("当前稿未审校");
  await page.screenshot({ path: info.outputPath("inline-review.png"), fullPage: true, scale: "css" });
  await page.getByRole("button", { name: "批量处理", exact: true }).click();
  await expect(row.getByRole("checkbox")).toBeDisabled();
  await rows.last().getByRole("checkbox").check();
  await expect(page.getByRole("button", { name: "批量起草 (1)" })).toBeEnabled();
  await expect(page.getByRole("button", { name: /采用所选|无需回复/ })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("draft-only.png"), fullPage: true, scale: "css" });
  await page.getByRole("button", { name: "退出批量" }).click();
  const edited = await patchTask(page.request, first, { action: "save_draft", draft: "谢谢您的认可，欢迎再来。" });
  const conflict = page.waitForResponse(/** 观察行内审核响应。 */ (response: Response): boolean => response.url().endsWith("/api/b2/review"));
  await adopt.click();
  expect((await conflict).status()).toBe(409);
  await expect(row).toContainText(edited.draft);
  expect((await currentTask(page.request, first.id)).decision).toBeNull();
  await adopt.click();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await currentTask(page.request, first.id)).decision?.draft).toBe(edited.draft);
  await undo.click();
  await expect(row).toContainText(edited.draft);
  await rows.filter({ hasText: pending.text }).getByRole("button", { name: "无需回复" }).click();
  await expect(rows).toHaveCount(2);
  await undo.click();
  await expect(rows).toHaveCount(3);
  await adopt.click();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "历史记录" }).click();
  await row.getByRole("button", { name: "复制回复" }).click();
  await expectClipboard(page, edited.draft);
  await expect.poll(/** 确认历史复制已登记。 */ async (): Promise<string | null> => (await currentTask(page.request, first.id)).copiedAt).toBeTruthy();
  const record = await currentTask(page.request, first.id);
  expect(record.manuallyRepliedAt).toBeNull();
  expect(record.decision?.draft).toBe(edited.draft);
  await row.getByRole("button", { name: "查看详情" }).click();
  await expect(page.getByRole("dialog", { name: "反馈详情" })).toContainText(feedback.text);
});

test("手写回复不触发模型，关闭抽屉后列表直接采用手写稿", async ({ page }) => {
  const shop = await createShop(page.request);
  const id = shop.merchant.id;
  await addFeedback(page.request, shop, 4, "前台很热情。");
  const drafts: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/b2\/(batch|tasks\/[^/]+\/messages)$/.test(request.url())) drafts.push(request.url());
  });
  await page.goto("/agents/review-reply?shop=" + id);
  const row = page.getByRole("article", { name: /条反馈/ });
  await row.getByRole("button", { name: "手写回复" }).click();
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  await expect(editor).toHaveValue("");
  const text = "谢谢您的肯定，我们会把这句表扬带给前台同事。";
  await editor.fill(text);
  await showQueue(page);
  await expect(row).toContainText(text);
  await row.getByRole("button", { name: "采用", exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "历史记录" }).click();
  await expect(row).toContainText(text);
  expect(drafts).toEqual([]);
});

test("星级和无评分可与时间组合筛选，批量起草保留原稿，跳过可撤销",
  /** 混选不同资格的反馈，检查每个动作只提交对应集合。 */
  async ({ page }: { page: Page }, info: TestInfo): Promise<void> => {
  const shop = await createShop(page.request);
  const shopId = shop.merchant.id;
  const { feedbackId } = await addFeedback(page.request, shop, 3, "今天上菜等了四十分钟。");
  const task = await createTask(page.request, shopId, feedbackId);
  const reviewed = await reviewedReply(page.request, task);
  await addFeedback(page.request, shop, 5, "排队等了很久，店员很耐心。");
  await addFeedback(page.request, shop, 5, "整体满意，发现好像重复扣款。");
  const imported = await page.request.post("/api/b2/import?shop=" + shopId, { data: {
    action: "add", row: { platform: "xiaohongshu", score: null, text: "窗边光线很好，就是等位有点久。",
      submitted: new Date(Date.now() - 2 * 86_400_000).toISOString() },
  } });
  expect(imported.status()).toBe(201);
  await page.goto("/agents/review-reply?shop=" + shopId);
  const rows = page.getByRole("article", { name: /条反馈/ });
  const selectAll = page.getByRole("checkbox", { name: "全选本页可批量处理的反馈" });
  /** 在工具栏精确定位动作及其实际数量。 */
  const button = (name: string): Locator => page.getByRole("button", { name, exact: true });
  const note = rows.filter({ hasText: "窗边光线" });
  const five = rows.filter({ hasText: "店员很耐心" });
  const three = rows.filter({ hasText: "上菜等了四十分钟" });
  const scores = scoreFilter(page);
  const time = page.getByLabel("评价时间");
  await expect(rows).toHaveCount(4);
  await scores.clear.click();
  await expect(scores.checked).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await expect(page.getByText("请选择星级或无评分")).toBeVisible();
  await scores.option("无评分").click();
  await scores.option("3 星").click();
  await expect(rows).toHaveCount(2);
  await expect(note).toBeVisible();
  await expect(three).toBeVisible();
  await time.selectOption("1");
  await expect(rows).toHaveCount(1);
  await expect(three).toBeVisible();
  await expect(scores.option("无评分")).toBeChecked();
  await page.screenshot({ path: info.outputPath("score-and-time.png") });
  await scores.restore.click();
  await expect(rows).toHaveCount(3);
  await expect(time).toHaveValue("1");
  await expect(scores.checked).toHaveCount(6);
  await time.selectOption("");
  await expect(rows).toHaveCount(4);
  await button("批量处理").click();
  await expect(rows.filter({ hasText: "重复扣款" }).getByRole("checkbox")).toBeDisabled();
  await selectAll.check();
  await expect(button("批量起草 (2)")).toBeEnabled();
  await expect(button("采用所选 (1)")).toBeEnabled();
  await expect(button("无需回复 (1)")).toBeEnabled();
  await page.screenshot({ path: info.outputPath("batch-selection.png"), fullPage: true, scale: "css" });
  await button("无需回复 (1)").click();
  await expect(three).toHaveCount(0);
  await expect(five.getByRole("checkbox")).toBeChecked();
  await expect(note.getByRole("checkbox")).toBeChecked();
  await button("撤销").click();
  await expect(three.getByRole("checkbox")).not.toBeChecked();
  await selectAll.check();
  await button("批量起草 (2)").click();
  await expect(page.getByText("已生成 2 条草稿", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(three).toContainText(reviewed.draft);
  await expect(three.getByRole("checkbox")).toBeChecked();
  for (const row of [five, note]) {
    await expect(row.getByRole("checkbox")).not.toBeChecked();
    await expect(row).toContainText("拟回复");
  }
  await expect(button("采用所选 (1)")).toBeEnabled();
  const saved = await workspace(page.request, shopId);
  expect(saved.tasks).toHaveLength(3);
  for (const entry of saved.tasks) {
    expect(entry.decision).toBeNull();
    expect(entry.manuallyRepliedAt).toBeNull();
  }
  await page.screenshot({ path: info.outputPath("batch-results.png"), fullPage: true, scale: "css" });
  // 第二个页面修改已选正文。旧页面整批失败后只保留另一条仍有效的勾选。
  await five.getByRole("checkbox").check();
  const peer = await page.context().newPage();
  await peer.goto("/agents/review-reply?shop=" + shopId + "&task=" + reviewed.id);
  const editor = peer.getByRole("textbox", { name: "回复草稿", exact: true });
  const edited = "上菜让您等了四十分钟，实在抱歉。";
  await expect(editor).toHaveValue(reviewed.draft);
  await Promise.all([expectDraftSave(peer, reviewed.id, edited), editor.fill(edited)]);
  await peer.close();
  const conflict = page.waitForResponse(/** 旧勾选不能覆盖手写稿。 */ (response: Response): boolean =>
    response.url().endsWith("/api/b2/review"));
  await button("采用所选 (2)").click();
  expect((await conflict).status()).toBe(409);
  await expect(three).toContainText(edited);
  await expect(three.getByRole("checkbox")).toBeDisabled();
  await expect(three.getByRole("checkbox")).not.toBeChecked();
  await expect(five.getByRole("checkbox")).toBeChecked();
  await expect(button("采用所选 (1)")).toBeEnabled();
  await page.evaluate(/** 长页截图前把固定导航恢复到页首。 */ (): void => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.screenshot({ path: info.outputPath("batch-conflict.png"), fullPage: true, scale: "css" });
  await button("门店回复偏好").click();
  const dialog = page.getByRole("dialog", { name: "门店回复偏好" });
  await dialog.getByRole("checkbox", { name: "自动起草回复" }).check();
  await dialog.getByRole("button", { name: "全部星级" }).click();
  for (const stars of [1, 2, 3, 4, 5]) await expect(dialog.getByLabel(stars + " 星")).toBeChecked();
  await dialog.getByRole("button", { name: "保存回复偏好" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await workspace(page.request, shopId)).preferences.autoScores).toEqual([1, 2, 3, 4, 5]);
});

test("整页批量起草可刷新恢复和取消，排队中的评价不能重复勾选", async ({ page, isMobile }, info) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 680 });
  const shop = await createShop(page.request);
  const shopId = shop.merchant.id;
  for (let index = 0; index < 20; index++) {
    // 最后一条使隔离模型进入临时失败的退避期，避免争抢最后一个任务的完成时刻。
    await addFeedback(page.request, shop, index % 5 + 1, index === 19 ? "语气再温和一点。" : "体验记录 " + index);
  }
  await page.goto("/agents/review-reply?shop=" + shopId);
  const rows = page.getByRole("article", { name: /条反馈/ });
  const selectAll = page.getByRole("checkbox", { name: "全选本页可批量处理的反馈" });
  const cancel = page.getByRole("button", { name: "取消起草" });
  await expect(rows).toHaveCount(20);
  await page.getByRole("button", { name: "批量处理", exact: true }).click();
  await selectAll.check();
  const draft = page.getByRole("button", { name: "批量起草 (20)" });
  await expect(draft).toBeEnabled();
  await page.screenshot({ path: info.outputPath("batch-full.png") });
  await rows.last().scrollIntoViewIfNeeded();
  await expect(draft).toBeInViewport({ ratio: 1 });
  await draft.click();
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await page.reload();
  await expect(page.getByRole("progressbar", { name: "批量起草进度" })).toBeVisible();
  await page.getByRole("button", { name: "批量处理", exact: true }).click();
  await expect(rows.filter({ hasText: "语气再温和一点。" }).getByRole("checkbox")).toBeDisabled();
  await page.screenshot({ path: info.outputPath("batch-progress.png") });
  await cancel.click();
  await expect(page.getByText(/^[1-9]\d* 条已取消$/)).toBeVisible();
  await expect(selectAll).toBeEnabled();
  await expect(selectAll).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  const saved = await workspace(page.request, shopId);
  expect(saved.activeBatches ?? []).toHaveLength(0);
  expect(saved.tasks.every(task => !task.run && !task.automation && !task.decision)).toBe(true);
});

test("导入平台原评后查看原评不动剪贴板，表格去重且不触发自动回复",
  /** 观察平台评价生成请求与保存结果，确认只有手动选中的原评会起草一次。 */
  async ({ page, context }: { page: Page; context: BrowserContext }, info: TestInfo): Promise<void> => {
  const shop = await createShop(page.request, true);
  const requests = replyRequests(page);
  const original = "https://www.dianping.com/review/123456789";
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(/** 记录原评链接，阻止离开隔离站点。 */ (): void => {
    document.addEventListener("click", /** 不触达平台，只记录用户点开的原评。 */ (event: MouseEvent): void => {
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[target=_blank]");
      if (!link) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      document.documentElement.dataset.testDestination = link.href;
    }, true);
  });
  await page.goto("/agents/review-reply?shop=" + shop.merchant.id);
  const add = page.getByRole("button", { name: "添加评价", exact: true });
  await add.click();
  await page.getByLabel("原评价链接（选填）").fill(original + "?share_token=discard");
  await page.getByRole("button", { name: "解析链接" }).click();
  await expect(page.getByRole("link", { name: "核对原评价" })).toHaveAttribute("href", original);
  await page.getByRole("combobox", { name: "评分", exact: true }).selectOption("5");
  const review = "口味不错，虽然等得久了些，还是值得。";
  await page.getByLabel("评价原文").fill(review);
  await page.getByLabel("保存后为这条评价起草回复").check();
  await page.getByRole("button", { name: "保存并起草" }).click();
  const editor = page.getByRole("textbox", { name: "回复草稿" });
  await expect(editor).toHaveValue(/\S/, { timeout: 15_000 });
  const draft = await editor.inputValue();
  await page.evaluate(/** 预置其他剪贴板内容。 */ (): Promise<void> => navigator.clipboard.writeText("保留已有内容"));
  const origin = page.getByRole("link", { name: "查看原评价" });
  await expect(origin).toHaveAttribute("href", original);
  await origin.click();
  await expect(page.locator("html")).toHaveAttribute("data-test-destination", original);
  await expectClipboard(page, "保留已有内容");
  expect((await workspace(page.request, shop.merchant.id)).tasks[0]?.copiedAt).toBeNull();
  await page.getByRole("button", { name: "仅复制回复" }).click();
  await expectClipboard(page, draft);
  await expect.poll(/** 核对原评的复制记录已写入。 */ async (): Promise<string | null | undefined> =>
    (await workspace(page.request, shop.merchant.id)).tasks[0]?.copiedAt).toBeTruthy();
  await page.screenshot({ path: info.outputPath("reply-link.png"), scale: "css" });
  await showQueue(page);

  await add.click();
  await page.getByRole("button", { name: "表格导入" }).click();
  await page.getByLabel("评价表格").setInputFiles({
    name: "reviews.csv", mimeType: "text/csv",
    buffer: Buffer.from("平台,评价内容,评分,评价编号\r\n大众点评," + review + ",5,123456789\r\n小红书,希望环境能更安静一些,,56789\r\n"),
  });
  await page.getByRole("button", { name: "预览表格" }).click();
  await expect(page.getByLabel("导入预览")).toContainText("待确认 2 条，已排除 0 条");
  await page.getByRole("button", { name: "确认导入" }).click();
  await expect(page.getByText("已添加 1 条评价，跳过 1 条重复记录")).toBeVisible();
  await page.getByRole("button", { name: "查看刚导入的评价" }).click();
  await expect(page.getByRole("article").filter({ hasText: "希望环境能更安静一些" })).toContainText("小红书");
  await expect(page.getByRole("article", { name: /条反馈/ })).toHaveCount(1);
  await page.getByRole("button", { name: "返回列表" }).click();
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await page.getByRole("button", { name: "无评分", exact: true }).click();
  await page.getByRole("button", { name: "应用筛选" }).click();
  await expect(page.getByRole("article", { name: /条反馈/ })).toHaveCount(1);
  await expect(page.getByRole("article", { name: /条反馈/ })).toContainText("希望环境能更安静一些");
  expect(requests).toMatchObject([{ action: "draft" }]);
  const saved = await workspace(page.request, shop.merchant.id);
  expect(saved.feedbacks).toHaveLength(2);
  expect(saved.tasks).toHaveLength(1);
  expect(saved.tasks[0]).toMatchObject({ draft, manuallyRepliedAt: null, decision: null });
  expect(await page.evaluate(/** 检查原评列表未超出视口。 */ (): number => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath("platform-list.png"), scale: "css" });
});

test("默认可见所有星级，按钮旁筛选临时选择，应用、重置和换页签都不启动写作",
  /** 通过实际定位和真实查询验证浮层，不用图片快照代替交互。 */
  async ({ page }: { page: Page }, info: TestInfo): Promise<void> => {
    const shop = await createShop(page.request);
    await addFeedback(page.request, shop, 5, "很好喝，不过这杯咖啡好像扣了两次款。");
    await addFeedback(page.request, shop, 2, "等了四十分钟，还没上菜。");
    await addFeedback(page.request, shop, 4, "坐在窗边看街景，挺舒服的。");
    const requests = replyRequests(page);
    await page.goto("/agents/review-reply?shop=" + shop.merchant.id);
    const rows = page.locator("article[data-feedback-id]");
    await expect(rows).toHaveCount(3);
    await expectNavigation(page);
    const trigger = page.getByRole("button", { name: /^(已)?筛选$/ });
    const panel = page.getByRole("dialog", { name: "筛选评价" });
    const star = panel.getByRole("group", { name: "评价星级" }).getByRole("button", { name: /5/ });
    await trigger.click();
    await expect(panel).toBeInViewport({ ratio: 1 });
    const button = (await trigger.boundingBox())!;
    const pop = (await panel.boundingBox())!;
    expect(Math.min(Math.abs(pop.y - button.y - button.height), Math.abs(button.y - pop.y - pop.height))).toBeLessThan(18);
    await star.click();
    await expect(rows).toHaveCount(3);
    await page.screenshot({ path: info.outputPath("filter.png"), scale: "css" });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await trigger.click();
    await expect(star).toHaveAttribute("aria-pressed", "false");
    await star.click();
    const apply = panel.getByRole("button", { name: "应用筛选" });
    await apply.click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("两次款");
    await trigger.click();
    await panel.getByRole("button", { name: "重置" }).click();
    await apply.click();
    await expect(rows).toHaveCount(3);
    await page.getByRole("button", { name: "需跟进", exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("两次款");
    expect(requests).toEqual([]);
    expect((await workspace(page.request, shop.merchant.id)).tasks).toEqual([]);
  },
);
