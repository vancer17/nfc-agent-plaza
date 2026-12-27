/**
 * B2 自动起草、列表审核、编辑与跨设备恢复的浏览器回归。
 * 使用隔离门店数据库；成功生成仅替代模型边界，真实生成质量单独验收。
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "./fixtures";
import type { ShopConfig } from "../src/domain/shops";
import type { B2Task, B2Workspace } from "../src/domain/b2/schema";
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

async function createTask(request: APIRequestContext, shopId: string, feedbackId: string): Promise<B2Task> {
  const response = await request.post("/api/b2/tasks", { data: { shopId, feedbackId, mode: "feedback" } });
  expect([200, 201]).toContain(response.status());
  return (await response.json()).task;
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

/** 替代模型输出，仍由真实草稿接口保存正文及版本，复制和刷新继续走真实接口。 */
async function mockReplies(page: Page, drafts: readonly string[]): Promise<{ messages: string[] }> {
  const captured = { messages: [] as string[] };
  await page.route(/\/api\/b2\/tasks\/[^/]+\/messages$/, async route => {
    const input = route.request().postDataJSON() as { revision: number; message: string };
    captured.messages.push(input.message);
    const taskId = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-2)!);
    const task = await currentTask(page.request, taskId);
    const saved = await patchTask(page.request, { ...task, revision: input.revision }, {
      action: "save_draft", draft: drafts[Math.min(captured.messages.length - 1, drafts.length - 1)],
    });
    await route.fulfill({ json: { task: saved } });
  });
  return captured;
}

/** 桌面侧栏与手机菜单均由现有工作台提供。 */
async function expectNavigation(page: Page) {
  const toggle = page.getByRole("button", { name: "打开工作台导航" });
  if (await toggle.isVisible()) await toggle.click();
  await expect(page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name: "评价回复", exact: true })).toBeVisible();
  if (await toggle.isVisible()) await page.keyboard.press("Escape");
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
  await page.getByRole("button", { name: "关闭反馈详情" }).click();
  await expect(page.getByRole("heading", { name: /评价回复/, level: 1 })).toBeVisible();
  await expectNavigation(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test("真实反馈一次起草即可复制，人工编辑复制当前正文并自动保存", async ({ page, context }, testInfo) => {
  const shop = await createShop(page.request);
  const feedback = await addFeedback(page.request, shop);
  const generated = "让你等了这么久，还得催菜，不好意思。也谢谢你喜欢我们做的菜。";
  const model = await mockReplies(page, [generated]);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/merchant/reviews?shop=" + shop.merchant.id + "&type=internal");
  await page.getByRole("link", { name: "起草回复", exact: true }).first().click();
  await expect(page).toHaveURL(/\/agents\/review-reply/);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  const copy = page.getByRole("button", { name: "复制回复", exact: true });
  await expect(editor).toHaveValue(generated);
  expect(model.messages).toHaveLength(1);
  await expect(copy).toBeEnabled();
  await expect(page.getByRole("button", { name: "确认当前版本", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存草稿", exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "允许采取的措施", exact: true })).toHaveCount(0);
  await expect(page.getByText("使用补偿", { exact: true })).toHaveCount(0);
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(generated);

  const revised = "上菜让你等久了，不好意思，也谢谢你把情况告诉我们。";
  await editor.fill(revised);
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(revised);
  await expect.poll(async () => (await workspace(page.request, shop.merchant.id)).tasks[0]?.draft).toBe(revised);
  const first = (await workspace(page.request, shop.merchant.id)).tasks[0];
  expect(first.review.id).toBe(feedback.feedbackId);
  expect(first.copiedAt).toBeTruthy();
  expect(first.manuallyRepliedAt).toBeNull();
  expect(first.handlingStatus).toBe("pending");

  const autosaved = revised + " 这次影响你吃饭了。";
  await editor.fill(autosaved);
  await expect.poll(async () => (await currentTask(page.request, first.id)).draft).toBe(autosaved);
  await page.reload();
  await expect(editor).toHaveValue(autosaved);
  await expect(copy).toBeEnabled();
  expect(model.messages).toHaveLength(1);
  await page.getByRole("button", { name: "关闭反馈详情" }).click();
  await page.getByRole("button", { name: "门店回复偏好", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "自动起草回复" })).not.toBeChecked();
  await page.getByRole("textbox", { name: "回复语气", exact: true }).fill("自然、简洁，像店主本人说话。");
  await page.getByRole("button", { name: "保存回复偏好", exact: true }).click();
  await page.getByRole("button", { name: "第 1 条反馈更多操作" }).click();
  await expect(copy).toBeEnabled();
  await expect(editor).toHaveValue(autosaved);
  await page.getByRole("button", { name: "关闭反馈详情" }).click();
  await expect(page.getByRole("heading", { name: /评价回复/, level: 1 })).toBeVisible();
  await expectNavigation(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: testInfo.outputPath("workspace.png"), fullPage: true });
});

test("快捷改写点击即执行，无需把要求再次发送", async ({ page }) => {
  const shop = await createShop(page.request);
  const { feedbackId } = await addFeedback(page.request, shop);
  const task = await createTask(page.request, shop.merchant.id, feedbackId);
  await patchTask(page.request, task, { action: "save_draft", draft: "这次让你等了这么久，实在不好意思，也谢谢你愿意告诉我们。" });
  const drafts = ["不好意思，让你久等了。", "结账让你多等了，抱歉。"];
  const model = await mockReplies(page, drafts);
  await page.goto("/agents/review-reply?shop=" + shop.merchant.id + "&task=" + task.id);
  await page.getByRole("button", { name: "简短一些", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(drafts[0]);
  expect(model.messages).toHaveLength(1);
  expect(model.messages[0]).toContain("简短");
  await page.getByRole("button", { name: "换个说法", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(drafts[1]);
  expect(model.messages).toHaveLength(2);
  await expect(page.getByRole("textbox", { name: "补充或修改要求", exact: true })).toHaveValue("");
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
  await expect(risk.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "全部采用" })).toBeDisabled();
  await rows.getByRole("checkbox").first().check();
  await expect(page.getByRole("button", { name: /采用所选.*1/ })).toBeEnabled();
  await page.getByRole("button", { name: "无需回复", exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(rows).toHaveCount(4);
  await selectAll.check();
  await page.getByRole("button", { name: /全部采用.*3/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(risk).toBeVisible();
  await page.getByRole("button", { name: "历史记录" }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.getByText("已采纳")).toHaveCount(3);
  await rows.first().getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("button", { name: "移回待确认" }).click();
  await page.getByRole("button", { name: /待确认 2/ }).click();
  await risk.getByRole("button", { name: /更多操作/ }).click();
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

test("改写服务失败保留旧稿及商家输入，仍可复制并刷新恢复", async ({ page }) => {
  const shop = await createShop(page.request);
  const { feedbackId } = await addFeedback(page.request, shop);
  const created = await createTask(page.request, shop.merchant.id, feedbackId);
  const draft = "上菜让你等了这么久，不好意思。";
  const task = await patchTask(page.request, created, { action: "save_draft", draft });
  await page.goto("/agents/review-reply?shop=" + shop.merchant.id + "&task=" + task.id);
  const editor = page.getByRole("textbox", { name: "回复草稿", exact: true });
  await page.getByRole("textbox", { name: "补充或修改要求", exact: true }).fill("语气再温和一点。");
  await page.getByRole("button", { name: "发送修改要求", exact: true }).click();
  await expect.poll(async () => (await currentTask(page.request, task.id)).runError).toBeTruthy();
  await expect(editor).toHaveValue(draft);
  await expect(editor).toBeEditable();
  await expect(page.getByRole("button", { name: "复制回复", exact: true })).toBeEnabled();
  const failed = await currentTask(page.request, task.id);
  expect(failed.messages.some(message => message.role === "user" && message.content === "语气再温和一点。")).toBe(true);
  expect(failed.messages.some(message => message.kind === "error")).toBe(true);
  await page.reload();
  await expect(editor).toHaveValue(draft);
});

test("真实反馈幂等、评价草稿排除和跨设备继续处理", async ({ page, browser, baseURL, signIn }) => {
  const shop = await createShop(page.request);
  const internal = await addFeedback(page.request, shop);
  const guestDraft = await addFeedback(page.request, shop, 4);
  const first = await createTask(page.request, shop.merchant.id, internal.feedbackId);
  const second = await createTask(page.request, shop.merchant.id, internal.feedbackId);
  expect(second.id).toBe(first.id);
  const current = await workspace(page.request, shop.merchant.id);
  expect(current.feedbacks.map(review => review.id)).toEqual([internal.feedbackId]);
  const rejected = await page.request.post("/api/b2/tasks", { data: { shopId: shop.merchant.id, feedbackId: guestDraft.feedbackId, mode: "feedback" } });
  expect([404, 409, 422]).toContain(rejected.status());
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
    await page.getByRole("button", { name: "关闭反馈详情" }).click();
    await page.getByRole("article").filter({ hasText: secondFeedback.text }).getByRole("button", { name: /更多操作/ }).click();
    await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(secondDraft);
  } finally { release(); }
  await requestFinished;
  await expect(page).toHaveURL(new RegExp("task=" + second.id));
  await expect(page.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(secondDraft);
  expect((await currentTask(page.request, second.id)).draft).toBe(secondDraft);
});

test("长列表滚动可直接审核，翻页清空勾选，末页移出后回到有效页", async ({ page }) => {
  const shop = await createShop(page.request);
  const shopId = shop.merchant.id;
  for (let index = 0; index < 21; index++) {
    const { feedbackId } = await addFeedback(page.request, shop, 2, "等了很久才上菜，第 " + index + " 份反馈。");
    const task = await createTask(page.request, shopId, feedbackId);
    await patchTask(page.request, task, { action: "save_draft", draft: "让您久等了，实在不好意思。" });
  }
  await page.goto("/agents/review-reply?shop=" + shopId);
  const all = page.getByRole("checkbox", { name: "全选本页可批量处理的反馈" });
  const rows = page.getByRole("article", { name: /条反馈/ });
  await expect(rows).toHaveCount(20);
  await rows.last().getByRole("checkbox").check();
  await expect(page.getByRole("button", { name: /采用所选.*1/ })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "下一页" }).click();
  await expect(rows).toHaveCount(1);
  await expect(all).not.toBeChecked();
  await all.check();
  await page.getByRole("button", { name: /全部采用.*1/ }).click();
  await expect(rows).toHaveCount(20);
  await expect(all).not.toBeChecked();
  await expect(page.getByRole("button", { name: "下一页" })).toHaveCount(0);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.getByRole("button", { name: "下一页" })).toBeEnabled();
});
