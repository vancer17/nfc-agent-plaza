/**
 * 新登记门店的到店评价端到端验收。
 *
 * 覆盖高分草稿回流、低分内部反馈隔离、关键视觉页面和平台入口边界。
 */
import { expect, test as base, type Page, type Request } from "@playwright/test";
import { mockNextDraft } from "./mock-a1-draft";
import { countGraphemes } from "../src/domain/a1/draft-text";

import type { ShopConfig } from "../src/domain/shops";
import { configureRestaurant } from "../test/fixtures/restaurant";

/** 用本次注册产生的真实卡号走顾客入口。 */
const test = base.extend<{ card: string }>({
  card: async ({ request }, provide) => {
    const register = await request.post("/api/merchant/shops", {data: {name: "青禾小馆", category: "restaurant"}});
    expect(register.status()).toBe(201);
    const draft: ShopConfig = (await register.json()).shop;
    const url = "/api/merchant/shops/" + draft.merchant.id;
    const saved = await request.put(url, {data: configureRestaurant(draft)});
    expect(saved.ok()).toBe(true);
    const shop: ShopConfig = (await saved.json()).shop;
    try { await provide(shop.cards[0].cardId); }
    finally { await request.put(url, {data: {...shop, status: "paused"}}); }
  },
});

/** 草稿接口请求计数器。 */
interface GenerateRequestCounter {
  /** 读取当前请求次数。 */
  read: () => number;
  /** 停止监听请求。 */
  stop: () => void;
}

/** 监听页面并统计 `/api/generate` 调用次数。 */
function trackGenerateRequests(page: Page): GenerateRequestCounter {
  let count = 0;

  /** 判断一个网络请求是否为草稿生成接口。 */
  function handleRequest(request: Request): void {
    if (request.url().endsWith("/api/generate")) count += 1;
  }

  page.on("request", handleRequest);
  return {
    read: /** 返回当前累计调用次数。 */ () => count,
    stop: /** 移除监听器。 */ () => page.off("request", handleRequest),
  };
}

test.beforeEach(
  /** 为每个测试授予剪贴板权限。 */
  async ({ context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  },
);

test("高分链路生成、编辑、确认并回流商家" /** 验证顾客表达草稿不会被自动发布且商家能看到确认结果。 */, async ({
  page, card,
}) => {
  const generateRequests = trackGenerateRequests(page);
  await page.goto(`/t/${card}`);
  await expect(page.getByRole("heading", { name: "青禾小馆" })).toBeVisible();

  await page.getByRole("link", { name: /写到店评价/ }).click();
  await page.getByRole("button", { name: "4 星" }).click();
  await expect(
    page.getByRole("heading", { name: "你想评价哪一项？" }),
  ).toBeVisible();

  const note = page.getByRole("textbox", { name: /补充一句/ });
  await expect(note).toHaveAttribute("placeholder", /这次到店/);
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  await expect(note).toHaveAttribute("placeholder", /红烧牛肉面/);
  await page.getByRole("button", { name: "等位快" }).click();
  await page.getByRole("button", { name: "菜品新鲜" }).click();
  await expect(note).toHaveAttribute("placeholder", /菜品新鲜/);
  const customerNote = "进门的时候我还在想要不要换一家，结果刚聊了两句就有座了。吃面时我先尝了几口配菜，嚼起来脆脆的，这个口感我挺喜欢。";
  await note.fill(customerNote);
  await mockNextDraft(page, "进门聊两句就有座了，面里的配菜吃着脆，这个口感我喜欢。");
  const firstResponse = page.waitForResponse("**/api/generate");
  await page.getByRole("button", { name: "生成评论草稿" }).click();

  await expect(
    page.getByRole("heading", { name: "这是一条草稿" }),
  ).toBeVisible();
  const editor = page.getByRole("textbox", { name: "可编辑评论草稿" });
  const response = await firstResponse;
  const firstPayload = response.request().postDataJSON().payload;
  await expect(page.getByText("你提供的素材", {exact: true})).toBeVisible();
  expect(firstPayload.customerNote).toBe(customerNote);
  expect(firstPayload).not.toHaveProperty("previousDraft");
  const firstText = await editor.inputValue();
  await expect(editor).toBeEditable();
  expect(firstText).toContain("配菜");
  await expect(page.getByText("你的补充", { exact: true })).toBeVisible();

  const editedText = "这碗红烧牛肉面我最想说的是配菜，吃起来脆脆的，我自己很喜欢这种口感。进门前还担心等位要花好一阵，和朋友说了两句话就坐下了。光这两点，对我来说就值得写几句。🍜";
  await editor.fill(editedText);
  await page.getByRole("button", { name: "换一版" }).click();
  await page.getByRole("button", { name: "保留我的修改" }).click();
  await expect(editor).toHaveValue(editedText);
  expect(generateRequests.read()).toBe(1);

  await page.getByRole("button", { name: "换一版" }).click();
  const nextText = "刚到的时候还想过要不要换家，聊了两句就有座了。这碗面的配菜吃着脆，我挺喜欢。";
  await mockNextDraft(page, nextText);
  const secondResponse = page.waitForResponse("**/api/generate");
  await page.getByRole("button", { name: "生成并替换" }).click();
  const rewrite = await secondResponse;
  expect(rewrite.request().postDataJSON().payload).toMatchObject({
    customerNote, previousDraft: editedText, variation: 2,
  });
  const rewrittenText = (await rewrite.json()).text;
  expect(rewrittenText).not.toBe(firstText);
  await expect(editor).toHaveValue(rewrittenText);
  await editor.fill(editedText);
  await expect(page.getByText(`${countGraphemes(editedText)}/200`, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "确认这段表达" }).click();
  await page.getByRole("button", { name: "复制已确认文本" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(editedText);
  expect(generateRequests.read()).toBe(2);

  await expect(page.getByText("复制完成")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "打开大众点评" }),
  ).toBeVisible();
  await expect(page.getByText("你可以打开下方平台")).toBeVisible();

  await page.getByRole("link", { name: "返回本店" }).click();
  await expect(page.getByRole("link", {name:/商家反馈视角/})).toHaveCount(0);
  generateRequests.stop();
});

test("首次失败留在素材页，评分、标签和补充可原样重试", async ({ page, card }) => {
  await page.goto(`/t/${card}/experience`);
  await page.getByRole("button", { name: "3 星" }).click();
  const note = page.getByRole("textbox", { name: /补充一句/ });
  const editor = page.getByRole("textbox", { name: "可编辑评论草稿" });
  const noteText = "我刚收起雨伞就坐下了。";
  await note.fill(noteText);
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  const tag = page.getByRole("button", { name: "等位快" });
  await tag.click();
  const generate = page.getByRole("button", { name: /生成评论草稿|重新生成/ });
  const failures = [
    { status: 503, json: { code: "model_unavailable", error: "服务暂时不可用" } },
    { status: 504, json: { code: "model_timeout", error: "生成超时" } },
    { status: 200, contentType: "application/json", body: "{" },
    { status: 200, json: { text: "缺少关联标识" } },
  ];

  await page.route("**/api/generate", (route) => route.abort("failed"), { times: 1 });
  await generate.click();
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toContainText("你填写的内容还在");
  for (const failure of failures) {
    await page.route("**/api/generate", (route) => route.fulfill(failure), { times: 1 });
    const response = page.waitForResponse("**/api/generate");
    await generate.click();
    expect((await response).request().postDataJSON().payload).toMatchObject({
      score: 3, customerNote: noteText, variation: 1,
    });
    await expect(alert).toContainText("你填写的内容还在");
    await expect(note).toHaveValue(noteText);
    await expect(tag).toHaveAttribute("aria-pressed", "true");
    await expect(editor).toHaveCount(0);
  }

  const text = "进门正忙着收伞，就已经能坐下了。";
  await mockNextDraft(page, text);
  await page.getByRole("button", { name: "重新生成" }).click();
  await expect(editor).toHaveValue(text);
  await page.getByRole("button", { name: "重新开始" }).click();
  await page.getByRole("button", { name: "4 星" }).click();
  await expect(note).toHaveValue("");
});

test("换稿失败和同稿不覆盖手动编辑，也不消耗次数", async ({ page, card }) => {
  await page.goto(`/t/${card}/experience`);
  await page.getByRole("button", { name: "4 星" }).click();
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  await page.getByRole("button", { name: "等位快" }).click();
  const draft = "进门没怎么等就有座。";
  await mockNextDraft(page, draft);
  const firstResponse = page.waitForResponse("**/api/generate");
  await page.getByRole("button", { name: "生成评论草稿" }).click();
  const original = await (await firstResponse).json();
  const editor = page.getByRole("textbox", { name: "可编辑评论草稿" });
  const edit = "进门刚收好伞就有位子坐了。";
  await editor.fill(edit);

  const different = "收起伞的工夫就能坐下来，今天不用站着等位。";
  const failures = [
    { status: 504, json: { error: "超时", code: "model_timeout" } },
    { status: 409, json: { error: "与当前版本相同", code: "unchanged_draft" } },
    { status: 200, json: { ...original, text: draft } },
    { status: 200, json: { ...original, text: edit } },
    { status: 200, json: { ...original, text: different, fallback: true } },
    { status: 200, json: { ...original, text: "   " } },
    { status: 200, json: { ...original, text: different }, wrongId: true },
  ];
  for (const result of failures) {
    await page.route("**/api/generate", (route) => {
      const requestId = result.wrongId ? original.requestId : route.request().postDataJSON().requestId;
      return route.fulfill({ status: result.status, json: { ...result.json, requestId } });
    }, { times: 1 });
    await page.getByRole("button", { name: "换一版" }).click();
    const response = page.waitForResponse("**/api/generate");
    await page.getByRole("button", { name: "生成并替换" }).click();
    expect((await response).request().postDataJSON().payload).toMatchObject({
      previousDraft: edit, variation: 2,
    });
    await expect(page.getByRole("main").getByRole("alert")).toContainText("已保留当前文字");
    await expect(editor).toHaveValue(edit);
    await expect(page.getByRole("button", { name: "确认这段表达" })).toBeEnabled();
  }

  await mockNextDraft(page, different);
  await page.getByRole("button", { name: "换一版" }).click();
  await page.getByRole("button", { name: "生成并替换" }).click();
  await expect(editor).toHaveValue(different);
  const last = "雨天本来担心进门还得等，能很快坐下是我最满意的一点。";
  await mockNextDraft(page, last);
  const lastResponse = page.waitForResponse("**/api/generate");
  await page.getByRole("button", { name: "换一版" }).click();
  expect((await lastResponse).request().postDataJSON().payload).toMatchObject({
    previousDraft: different, variation: 3,
  });
  await expect(editor).toHaveValue(last);
  await expect(page.getByRole("button", { name: "换一版" })).toBeDisabled();
});

test("低分链路只产生内部反馈" /** 验证低分页面没有公开草稿、复制或平台入口。 */, async ({
  page, card,
}) => {
  const generateRequests = trackGenerateRequests(page);
  await page.goto(`/t/${card}`);
  await page.getByRole("link", { name: /写到店评价/ }).click();
  await page.getByRole("button", { name: "2 星" }).click();

  await expect(
    page.getByRole("heading", { name: "告诉我们哪里需要改进" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /复制/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /打开大众点评/ })).toHaveCount(
    0,
  );

  await page
    .getByPlaceholder("例如：结账时排队较久，希望能增加收银人员。")
    .fill("今天等位时间有点久，希望改进叫号提示。");
  await page.getByRole("button", { name: "发送给商家" }).click();
  await expect(page.getByRole("heading", { name: "反馈已送达" })).toBeVisible();

  await expect(page.getByRole("link", {name:/商家反馈视角/})).toHaveCount(0);
  expect(generateRequests.read()).toBe(0);
  generateRequests.stop();
});

test("关键页面视觉基线" /** 保存卡片落地页和评分页的移动端真实截图。 */, async ({
  page, card,
}) => {
  await page.goto(`/t/${card}`);
  await expect(page.getByRole("heading", { name: "青禾小馆" })).toBeVisible();
  await expect(page).toHaveScreenshot("a1-card-landing.png", {
    mask: [page.getByText(card, {exact: true})],
    fullPage: true,
  });

  await page.getByRole("link", { name: /写到店评价/ }).click();
  await expect(
    page.getByRole("heading", { name: "这次到店感受怎么样？" }),
  ).toBeVisible();
  await expect(page).toHaveScreenshot("a1-rating.png", {
    fullPage: true,
  });

  await page.getByRole("button", { name: "4 星" }).click();
  await expect(
    page.getByRole("heading", { name: "你想评价哪一项？" }),
  ).toBeVisible();
  await expect(page).toHaveScreenshot("a1-details.png", {
    fullPage: true,
  });

  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  await page.getByRole("button", { name: "等位快" }).click();
  await page.getByRole("button", { name: "菜品新鲜" }).click();
  await mockNextDraft(page, "等位比我预想的快，配菜吃起来也挺新鲜。");
  const withoutNote = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "生成评论草稿" }).click();
  expect((await withoutNote).postDataJSON().payload).not.toHaveProperty("customerNote");
  const editor = page.getByRole("textbox", { name: "可编辑评论草稿" });
  await expect(editor).toBeVisible();
  await expect(page.getByText("你的补充", { exact: true })).toHaveCount(0);
  await expect(page).toHaveScreenshot("a1-draft.png", {
    fullPage: true,
    mask: [editor],
    maskColor: "#ece7dc",
  });
});
