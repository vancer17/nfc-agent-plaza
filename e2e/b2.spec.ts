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

/** 区分详情按钮、图标和批量操作，按实际可访问名称定位。 */
function button(page: Page, name: string): Locator {
  return page.getByRole("button", { name, exact: true });
}

/** 浮层的修改先暂存，应用后才更新本店列表。 */
async function filterRatings(page: Page, labels: string[]): Promise<void> {
  await button(page, "筛选").click();
  const stars = page.getByRole("group", { name: "评价星级" });
  for (const name of labels) await stars.getByRole("button", { name, exact: true }).click();
  await button(page, "应用筛选").click();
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
  await expect(rows).toHaveCount(4);
  await expect(risk).toContainText("核实");
  await expect(rows.getByRole("checkbox")).toHaveCount(0);
  await button(page, "批量处理").click();
  await expect(risk.getByRole("checkbox")).toBeDisabled();
  await rows.filter({ hasText: "桌上没有纸巾" }).getByRole("checkbox").check();
  await button(page, "无需回复 (1)").click();
  await expect(rows).toHaveCount(3);
  await button(page, "撤销").click();
  await expect(rows).toHaveCount(4);
  for (const item of ["桌上没有纸巾", "餐里还有辣油", "等了半小时"]) {
    await rows.filter({ hasText: item }).getByRole("checkbox").check();
  }
  await button(page, "采用所选 (3)").click();
  await expect(rows).toHaveCount(1);
  await button(page, "历史记录").click();
  await expect(rows).toHaveCount(3);
  await expect(rows.getByRole("checkbox")).toHaveCount(0);
  await button(page, "需跟进").click();
  await expect(rows).toHaveCount(1);
  await risk.getByRole("button").click();
  await button(page, "更多").click();
  await button(page, "只采用").click();
  const verify = page.getByRole("dialog", { name: "请核对这条评价" });
  await verify.getByRole("button", { name: "确认采用" }).click();
  await expect.poll(async () => (await workspace(page.request, shopId)).historyCount).toBe(4);
  expect((await workspace(page.request, shopId)).followCount).toBe(1);
  await page.goto("/agents/review-reply?shop=" + shopId);
  await button(page, "需跟进").click();
  await risk.getByRole("button").click();
  await button(page, "更多").click();
  await button(page, "添加备注").click();
  await page.getByRole("textbox", { name: "跟进备注" }).fill("已核对当日订单并回复顾客。");
  await page.getByRole("checkbox", { name: "这件事已处理好" }).check();
  await button(page, "保存").click();
  await expect.poll(async () => (await workspace(page.request, shopId)).followCount).toBe(0);
  expect((await workspace(page.request, shopId)).historyCount).toBe(4);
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
  await expect(rows.getByRole("checkbox", { checked: true })).toHaveCount(0);
  for (const item of await rows.getByRole("checkbox").all()) await item.check();
  await page.getByRole("button", { name: "采用所选 (2)" }).click();
  await expect(rows).toHaveCount(20);
  await expect(rows.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "下一页" })).toHaveCount(0);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.getByRole("button", { name: "下一页" })).toBeEnabled();
});

test("全星级可见，收窄筛选清空勾选，无稿可补记实发，原文不会变成稿件",
  /** 登记时从真实原评进入，不需要生成或预先采用。 */
  async ({ page }): Promise<void> => {
    const shop = await createShop(page.request);
    for (let score = 1; score <= 5; score++) await addFeedback(page.request, shop, score, "今天的茶 " + score);
    const requests = replyRequests(page);
    await page.goto("/agents/review-reply?shop=" + shop.merchant.id);
    const rows = page.locator("article[data-feedback-id]");
    await expect(rows).toHaveCount(5);
    await button(page, "批量处理").click();
    await page.getByRole("checkbox", { name: "全选待起草" }).check();
    await expect(button(page, "批量起草 (5)")).toBeEnabled();
    await filterRatings(page, ["5 星"]);
    await expect(rows).toHaveCount(1);
    await expect(rows.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await button(page, "退出批量").click();
    await rows.getByRole("button").click();
    await button(page, "更多").click();
    await button(page, "我已回复").click();
    const actual = "感谢您喜欢今天的茶。";
    await page.getByRole("textbox", { name: "发出的回复" }).fill(actual);
    await button(page, "保存").click();
    await expect.poll(async () => (await workspace(page.request, shop.merchant.id)).historyCount).toBe(1);
    await page.goto("/agents/review-reply?shop=" + shop.merchant.id);
    await button(page, "历史记录").click();
    await expect(rows).toHaveCount(1);
    await rows.getByRole("button").click();
    await expect(page.getByRole("region", { name: "回复内容" })).toContainText(actual);
    await expect(button(page, "移回待处理")).toHaveCount(0);
    expect(requests).toEqual([]);
    const history = await page.request.get("/api/b2/workspace?tab=history&shop=" + shop.merchant.id);
    expect((await history.json()).tasks).toMatchObject([{ draft: "", repliedDraft: actual, repliedDraftVersion: null }]);
  });

test("手动跟随非连续星级偏好时保留五星投诉，切换门店重置条件",
  /** 默认全星与起草范围独立，筛选变化不会触发模型调用。 */
  async ({ page }): Promise<void> => {
    const shop = await createShop(page.request);
    const other = await createShop(page.request);
    const id = shop.merchant.id;
    await addFeedback(page.request, shop, 5, "服务很好。");
    await addFeedback(page.request, shop, 5, "好像重复扣款了。");
    await addFeedback(page.request, shop, 1, "预约排队时间太长。");
    await addFeedback(page.request, shop, 2, "没找到停车场。");
    await addFeedback(page.request, shop, 3, "等位区没有饮用水。");
    await addFeedback(page.request, other, 4, "本次体验挺好。");
    const saved = await page.request.put("/api/b2/preferences", { data: {
      shopId: id, version: 1, voice: "", examples: [], autoDraft: true, autoScores: [1, 3], autoComplaints: true,
    } });
    expect(saved.status()).toBe(200);
    await page.goto("/agents/review-reply?shop=" + id);
    const rows = page.locator("article[data-feedback-id]");
    await expect(rows).toHaveCount(5);
    await button(page, "筛选").click();
    await page.getByRole("checkbox", { name: "跟随门店自动起草偏好" }).check();
    await button(page, "应用筛选").click();
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "重复扣款" })).toHaveCount(1);
    await page.getByRole("combobox", { name: "回复门店" }).selectOption(other.merchant.id);
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("本次体验挺好");
    await expect(button(page, "筛选")).toBeVisible();
    expect((await workspace(page.request, id)).tasks).toHaveLength(0);
  });

test("手改后采用并复制所见稿，进入下一条，撤销后恢复原稿且不动剪贴板",
  /** 验证剪贴板、手稿、采用快照和真实列表位置。 */
  async ({ page, context }, info): Promise<void> => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const shop = await createShop(page.request);
    const requests = replyRequests(page);
    const id = shop.merchant.id;
    for (const text of ["咖啡很好喝。", "喜欢这里的音乐。", "窗边光线好。"]) await addFeedback(page.request, shop, 5, text);
    const current = await workspace(page.request, id);
    const first = await createTask(page.request, id, current.feedbacks[0].id);
    const next = current.feedbacks[1];
    await page.goto("/agents/review-reply?shop=" + id + "&task=" + first.id);
    const editor = page.getByRole("textbox", { name: "回复草稿" });
    const draft = "谢谢你喜欢这里，下次见！";
    await editor.fill(draft);
    await page.screenshot({ path: info.outputPath("editor.png"), scale: "css" });
    await button(page, "采用并复制").click();
    await expectClipboard(page, draft);
    await expect(page.getByRole("region", { name: "顾客反馈原文" })).toContainText(next.text);
    const adopted = await currentTask(page.request, first.id);
    expect(adopted).toMatchObject({ draft, decision: { kind: "adopt", draft }, manuallyRepliedAt: null });
    await page.evaluate(/** 已复制其他内容后，撤销不能覆盖。 */ (): Promise<void> => navigator.clipboard.writeText("另一次复制"));
    await button(page, "撤销").click();
    await expect(editor).toHaveValue(draft);
    await expectClipboard(page, "另一次复制");
    expect((await currentTask(page.request, first.id)).decision).toBeNull();
    await button(page, "无需回复").click();
    await expect(page.getByRole("region", { name: "顾客反馈原文" })).toContainText(next.text);
    await expectClipboard(page, "另一次复制");
    expect(requests).toHaveLength(0);
  });

test("拒绝剪贴板授权只提供手动复制，不提交采用或切换评价",
  /** 明确模拟浏览器拒绝写入，核对没有登记复制事件。 */
  async ({ page }): Promise<void> => {
    const task = await savedReply(page.request);
    await page.addInitScript(/** 在应用载入前替换浏览器能力。 */ (): void => {
      document.execCommand = /** 浏览器同时禁止选区复制回退。 */ (): boolean => false;
      Object.defineProperty(navigator, "clipboard", { value: {
        /** 模拟系统权限拒绝。 */
        async writeText(): Promise<void> { throw new DOMException("拒绝", "NotAllowedError"); },
      } });
    });
    await page.goto("/agents/review-reply?shop=" + task.shopId + "&task=" + task.id);
    await button(page, "采用并复制").click();
    await expect(page.getByRole("textbox", { name: "待复制的正文" })).toHaveValue(task.draft);
    expect(await currentTask(page.request, task.id)).toMatchObject({ draft: task.draft, decision: null, copiedAt: null });
  });

test("星级、无评分和时间组合筛选，混选按动作计数，新稿不继承勾选",
  /** 对比普通就绪稿、无稿与需单独核实的五星评价。 */
  async ({ page }): Promise<void> => {
    const shop = await createShop(page.request);
    const shopId = shop.merchant.id;
    const { feedbackId } = await addFeedback(page.request, shop, 3, "今天上菜等了四十分钟。");
    const reviewed = await reviewedReply(page.request, await createTask(page.request, shopId, feedbackId));
    await addFeedback(page.request, shop, 5, "排队等了很久，店员很耐心。");
    await addFeedback(page.request, shop, 5, "整体满意，发现好像重复扣款。");
    const imported = await page.request.post("/api/b2/import?shop=" + shopId, { data: {
      action: "add", row: { platform: "xiaohongshu", score: null, text: "窗边光线很好，就是等位有点久。",
        submitted: new Date(Date.now() - 2 * 86_400_000).toISOString() },
    } });
    expect(imported.status()).toBe(201);
    await page.goto("/agents/review-reply?shop=" + shopId);
    const rows = page.locator("article[data-feedback-id]");
    await expect(rows).toHaveCount(4);
    await filterRatings(page, ["5 星", "无评分"]);
    await expect(rows).toHaveCount(3);
    await button(page, "已筛选").click();
    await page.getByLabel("评价时间").selectOption("1");
    await button(page, "应用筛选").click();
    await expect(rows).toHaveCount(2);
    await button(page, "已筛选").click();
    await button(page, "重置").click();
    await button(page, "应用筛选").click();
    await expect(rows).toHaveCount(4);
    await button(page, "批量处理").click();
    await page.getByRole("checkbox", { name: "全选待起草" }).check();
    const three = rows.filter({ hasText: "上菜等了四十分钟" }).getByRole("checkbox");
    await expect(three).not.toBeChecked();
    await expect(rows.filter({ hasText: "重复扣款" }).getByRole("checkbox")).toBeDisabled();
    await three.check();
    await expect(button(page, "采用所选 (1)")).toBeEnabled();
    await button(page, "批量起草 (2)").click();
    await expect.poll(async () => (await workspace(page.request, shopId)).tasks.filter(task => task.draft).length,
      { timeout: 20000 }).toBe(3);
    await expect(rows.filter({ hasText: "窗边光线" }).getByRole("checkbox")).not.toBeChecked();
    expect((await currentTask(page.request, reviewed.id)).draft).toBe(reviewed.draft);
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
  const selectAll = page.getByRole("checkbox", { name: "全选待起草" });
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

test("加载计数和切换评价时页签、列表与翻页按钮不闪动",
  /** 在响应返回前主动取样，避免最终页面正确却漏掉中间帧的闪灰和跳位。 */
  async ({ page, isMobile }): Promise<void> => {
    const shop = await createShop(page.request);
    await addFeedback(page.request, shop, 5, "窗前的座位很舒服。");
    await addFeedback(page.request, shop, 4, "燕麦拿铁很好喝。");
    if (isMobile) {
      for (let n = 1; n <= 6; n++) await addFeedback(page.request, shop, 5, "来过第 " + n + " 次。");
    }
    const firstLoad = Promise.withResolvers<void>();
    await page.route("**/api/b2/workspace?*", async route => {
      await firstLoad.promise;
      await route.continue();
    }, { times: 1 });
    await page.goto("/agents/review-reply?shop=" + shop.merchant.id);
    const follow = button(page, "需跟进");
    await expect(follow).toBeDisabled();
    const tabBefore = await follow.boundingBox();
    firstLoad.resolve();
    await expect(follow).toBeEnabled();
    expect(await follow.boundingBox()).toEqual(tabBefore);

    const reviews = page.locator("article[data-feedback-id] button");
    const target = isMobile ? reviews.last() : reviews.first();
    if (isMobile) await target.evaluate(/** 末尾最容易被详情变高的布局截断。 */ (el: Element): void =>
      el.scrollIntoView({ block: "end", behavior: "instant" }));
    const rowBefore = await target.boundingBox();
    const next = button(page, "下一条");
    const arrowBefore = isMobile ? null : await next.boundingBox();
    const opening = Promise.withResolvers<void>();
    await page.route("**/api/b2/tasks", async route => {
      await opening.promise;
      await route.continue();
    }, { times: 1 });
    await target.click();
    try {
      await expect(target).toBeDisabled();
      await expect(target).toHaveCSS("opacity", "1");
      await expect(follow).toHaveCSS("opacity", "1");
      expect(await target.boundingBox()).toEqual(rowBefore);
      if (!isMobile) await expect(next).toHaveCSS("opacity", "1");
    } finally {
      opening.resolve();
    }
    await expect(button(page, "更多")).toBeVisible();
    if (isMobile) {
      await button(page, "列表").click();
      await expect(target).toBeVisible();
      expect(await target.boundingBox()).toEqual(rowBefore);
    } else {
      expect(await next.boundingBox()).toEqual(arrowBefore);
    }
  });
