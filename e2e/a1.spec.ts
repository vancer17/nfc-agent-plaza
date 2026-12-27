/**
 * 新登记门店的到店评价端到端验收。
 *
 * 覆盖全星级店内反馈、原文和整理稿隔离、关键视觉页面和平台入口边界。
 */
import { expect, test as base, type Page, type Request } from "./fixtures";
import { mockNextDraft, readDraftRequest } from "./mock-a1-draft";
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

test("高分链路生成、编辑、确认并回流商家" /** 验证顾客表达草稿不会被自动发布且商家能看到确认结果。 */, async ({
  page, card,
}) => {
  const generateRequests = trackGenerateRequests(page);
  await page.goto(`/t/${card}`);
  await expect(page.getByRole("heading", { name: "青禾小馆" })).toBeVisible();

  await page.getByRole("link", { name: /写到店评价/ }).click();
  await page.getByRole("button", { name: "4 星" }).click();
  await expect(
    page.getByRole("heading", { name: "这次体验怎么样？" }),
  ).toBeVisible();

  const note = page.getByRole("textbox", { name: /补充感受/ });
  await expect(note).toHaveAttribute("placeholder", /这次到店/);
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  await expect(note).toHaveAttribute("placeholder", /红烧牛肉面/);
  await page.getByRole("button", { name: "等位快" }).click();
  await page.getByRole("button", { name: "菜品新鲜" }).click();
  await expect(note).toHaveAttribute("placeholder", /菜品新鲜/);
  const customerNote = "进门的时候我还在想要不要换一家，结果刚聊了两句就有座了。吃面时我先尝了几口配菜，嚼起来脆脆的，这个口感我挺喜欢。";
  await note.fill(customerNote);
  await expect(page.getByRole("button", { name: "复制原文并打开大众点评" })).toBeEnabled();
  await mockNextDraft(page, "进门聊两句就有座了，面里的配菜吃着脆，这个口感我喜欢。");
  const firstResponse = page.waitForResponse("**/api/generate");
  await page.getByRole("button", { name: "AI 帮我写评价" }).click();

  await expect(
    page.getByRole("heading", { name: "你的评价" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "仅复制", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "复制并打开大众点评", exact: true })).toBeEnabled();
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  const response = await firstResponse;
  const firstPayload = response.request().postDataJSON().payload;
  await page.getByText("查看素材", { exact: true }).click();
  expect(firstPayload.customerNote).toBe(customerNote);
  expect(firstPayload).not.toHaveProperty("previousDraft");
  const firstText = await editor.inputValue();
  await expect(editor).toBeEditable();
  expect(firstText).toContain("配菜");
  await expect(page.getByText(customerNote, { exact: true })).toBeVisible();

  const editedText = "这碗红烧牛肉面我最想说的是配菜，吃起来脆脆的，我自己很喜欢这种口感。进门前还担心等位要花好一阵，和朋友说了两句话就坐下了。光这两点，对我来说就值得写几句。🍜";
  await editor.fill(editedText);
  await page.getByRole("button", { name: "修改素材" }).click();
  await expect(note).toHaveValue(customerNote);
  await page.getByRole("button", { name: "查看评价草稿" }).click();
  await expect(editor).toHaveValue(editedText);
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
  await page.getByRole("button", { name: "仅发送给商家" }).click();
  await expect(page.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
  await page.getByText("查看反馈内容").click();
  await expect(page.getByText(editedText, { exact: true })).toBeVisible();
  expect(generateRequests.read()).toBe(2);
  await expect(page.getByRole("button", { name: /复制/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "打开大众点评" })).toBeVisible();

  await page.getByRole("link", { name: "返回本店" }).click();
  await expect(page.getByRole("link", {name:/商家反馈视角/})).toHaveCount(0);
  generateRequests.stop();
});

test("首次失败留在素材页，评分、标签和补充可原样重试", async ({ page, card }) => {
  await page.goto(`/t/${card}/experience`);
  await page.getByRole("button", { name: "3 星" }).click();
  const note = page.getByRole("textbox", { name: /补充感受/ });
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  const noteText = "我刚收起雨伞就坐下了。";
  await note.fill(noteText);
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  const tag = page.getByRole("button", { name: "等位快" });
  await tag.click();
  const generate = page.getByRole("button", { name: /AI 帮我写评价|重新生成/ });
  const preview = JSON.stringify({ type: "preview", text: "刚收起雨伞" }) + "\n";
  const failures = [
    { status: 503, json: { code: "model_unavailable", error: "服务暂时不可用" } },
    { status: 504, json: { code: "model_timeout", error: "生成超时" } },
    { status: 200, contentType: "application/json", body: "{" },
    { status: 200, json: { text: "缺少关联标识" } },
    { status: 200, contentType: "application/x-ndjson", body: preview },
    { status: 200, contentType: "application/x-ndjson", body: preview +
      JSON.stringify({ type: "error", code: "model_unavailable", status: 502, error: "生成失败" }) + "\n" },
  ];

  await page.route("**/api/generate", (route) => route.abort("failed"), { times: 1 });
  await generate.click();
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toContainText("你填写的内容还在");
  await expect(note).toHaveValue(noteText);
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
  await page.getByRole("button", { name: "AI 帮我写评价" }).click();
  const original = await (await firstResponse).json();
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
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
    await expect(page.getByRole("button", { name: "仅发送给商家" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "仅复制", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "复制并打开大众点评", exact: true })).toBeEnabled();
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

test("低分可复制原文前往平台，或不调用模型直接发送反馈" /** 明确发送前不自动生成或提交。 */, async ({
  page, card,
}) => {
  const generateRequests = trackGenerateRequests(page);
  await page.goto(`/t/${card}`);
  await page.getByRole("link", { name: /写到店评价/ }).click();
  await page.getByRole("button", { name: "2 星" }).click();

  await expect(page.getByRole("heading", { name: "这次体验怎么样？" })).toBeVisible();
  await expect(page.getByRole("button", { name: "打开大众点评" })).toBeVisible();

  const text = "今天等位时间有点久，希望改进叫号提示。";
  await page.getByRole("textbox", { name: "补充感受" }).fill(text);
  await expect(page.getByRole("button", { name: "AI 帮我写评价" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "复制原文并打开大众点评" })).toBeEnabled();
  const submitted = page.waitForRequest(request =>
    request.url().endsWith("/api/shop-visits/" + card) && Boolean(request.postDataJSON()?.feedback));
  await page.getByRole("button", { name: "仅发送给商家" }).click();
  expect((await submitted).postDataJSON().feedback).toEqual({
    score: 2, itemId: null, tagIds: [], text, contentKind: "original",
  });
  await expect(page.getByRole("heading", { name: "反馈已送达" })).toBeVisible();

  await expect(page.getByRole("link", {name:/商家反馈视角/})).toHaveCount(0);
  expect(generateRequests.read()).toBe(0);
  generateRequests.stop();
});

test("关键页面视觉基线" /** 核对落地页、初始表单、填写完成和生成后直接复制的布局。 */, async ({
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
    page.getByRole("heading", { name: "这次体验怎么样？" }),
  ).toBeVisible();
  await expect(page).toHaveScreenshot("a1-rating.png", {
    fullPage: true,
  });

  await page.getByRole("button", { name: "4 星" }).click();
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  await page.getByRole("button", { name: "等位快" }).click();
  await page.getByRole("button", { name: "菜品新鲜" }).click();
  const note = page.getByRole("textbox", { name: "补充感受" });
  const generate = page.getByRole("button", { name: "AI 帮我写评价" });
  await note.focus();
  await expect.poll(async () => {
    const field = await note.boundingBox();
    const button = await generate.boundingBox();
    return Boolean(field && button && field.y + field.height <= button.y);
  }).toBeTruthy();
  await note.blur();
  await expect(generate).toBeEnabled();
  await expect(page).toHaveScreenshot("a1-details.png", { fullPage: true });

  await mockNextDraft(page, "等位比我预想的快，配菜吃起来也挺新鲜。");
  const withoutNote = page.waitForRequest("**/api/generate");
  await generate.click();
  expect((await withoutNote).postDataJSON().payload).not.toHaveProperty("customerNote");
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  await expect(editor).toBeVisible();
  await expect(page.getByText("补充感受", { exact: true })).toHaveCount(0);
  await expect(page).toHaveScreenshot("a1-draft.png", { fullPage: true });
});

test("仅凭照片一次出稿，手动编辑后融入感受，移除照片后只使用原文", async ({ page, card }) => {
  const generateRequests = trackGenerateRequests(page);
  const visionRequests: Request[] = [];
  await page.route("**/api/vision/" + card, route => {
    visionRequests.push(route.request());
    return route.abort();
  });
  await page.goto(`/t/${card}/experience`);
  const generate = page.getByRole("button", { name: "AI 帮我写评价" });
  const note = page.getByRole("textbox", { name: "补充感受" });
  const photo = page.getByRole("region", { name: "评价图片" });
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  await page.getByRole("button", { name: "1 星" }).click();
  await expect(generate).toBeDisabled();
  await expect(photo.getByText("0/2000", { exact: true })).toBeVisible();
  await expect(photo.getByRole("button", { name: "添加照片" })).toHaveCount(0);
  await expect(photo.getByRole("button", { name: "拍照" })).toBeVisible();
  const album = page.waitForEvent("filechooser");
  await photo.getByRole("button", { name: "从相册选择" }).click();
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJklEQVR4nGM0nxjGQEvARFPTRy0YtWDUglELRi0YtWDUglELqAYACnIBTi10gaUAAAAASUVORK5CYII=", "base64");
  await (await album).setFiles({ name: "personal.png", mimeType: "image/png", buffer: image });
  await expect(page.getByRole("dialog", { name: "添加照片" })).toHaveCount(0);
  await expect(photo.getByRole("img")).toBeVisible();
  await expect(photo.getByText(/personal\.png|点击识别后/)).not.toBeVisible();
  await expect(photo.getByRole("button", { name: "识别图片" })).toHaveCount(0);
  await expect(note).toHaveValue("");
  expect(generateRequests.read()).toBe(0);

  const draft = "牛肉面里有几片牛肉，旁边还配了碟小菜。";
  const detail = "牛肉面的味道对我来说有点咸，吃到后面就更明显了。";
  const alternative = "牛肉面咸淡刚好，配着小菜吃我觉得挺合适的。";
  await mockNextDraft(page, draft, { stream: true, suggestions: [detail, alternative] });
  const first = page.waitForRequest("**/api/generate");
  await generate.click();
  const materials = { cardId: card, itemId: null, tagIds: [], selectionKey: expect.any(String), score: 1 };
  const request = await first;
  expect(request.headers().accept).toContain("application/x-ndjson");
  expect(request.headers()["content-type"]).toContain("multipart/form-data");
  expect(request.postDataBuffer()?.toString("latin1")).not.toContain("personal.png");
  expect((await readDraftRequest(request)).payload).toEqual({ ...materials, variation: 1 });
  await expect(editor).toHaveValue(draft);
  const supplement = page.getByRole("region", { name: "补充真实感受" });
  const edited = "这碗牛肉面还配了碟小菜。";
  await editor.fill(edited);
  await supplement.getByRole("button", { name: detail }).click();
  await expect(supplement.getByRole("button", { name: alternative })).toHaveAttribute("aria-pressed", "false");
  await expect(editor).toHaveValue(edited);
  expect(generateRequests.read()).toBe(1);

  const merge = page.getByRole("button", { name: "融入评价（1）" });
  await holdDraftStream(page, "这碗面");
  await merge.click();
  await expect(editor).toHaveValue("这碗面");
  await page.getByRole("button", { name: "取消生成" }).click();
  await expect(editor).toHaveValue(edited);
  await expect(supplement.getByRole("button", { name: detail })).toHaveAttribute("aria-pressed", "true");
  const supplemented = "这碗牛肉面配了碟小菜，面吃着有点咸，越吃越觉得咸。";
  await mockNextDraft(page, supplemented, { stream: true });
  const merging = page.waitForRequest("**/api/generate");
  await merge.click();
  expect((await readDraftRequest(await merging)).payload).toEqual({
    ...materials, variation: 1, previousDraft: edited, experienceDetails: [detail],
  });
  await expect(editor).toHaveValue(supplemented);
  await expect(page.getByRole("button", { name: "复制并打开大众点评" })).toBeEnabled();
  await page.getByRole("button", { name: "修改素材" }).click();
  await expect(note).toHaveValue("");
  await expect(photo.getByRole("img")).toBeVisible();
  await page.getByRole("button", { name: "查看评价草稿" }).click();
  await expect(editor).toHaveValue(supplemented);
  expect(generateRequests.read()).toBe(2);

  const rewritten = "这碗牛肉面对我来说咸了点。";
  await mockNextDraft(page, rewritten);
  const rewrite = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "换一版" }).click();
  const rewritePayload = (await readDraftRequest(await rewrite)).payload;
  expect(rewritePayload).toMatchObject({ ...materials, variation: 2, previousDraft: supplemented });
  expect(rewritePayload).not.toHaveProperty("experienceDetails");
  await expect(editor).toHaveValue(rewritten);
  await page.getByRole("button", { name: "修改素材" }).click();
  const text = "有点咸，等位也久。";
  await note.fill(text);
  const withText = "牛肉面有点咸，等位也久。";
  await mockNextDraft(page, withText);
  const updated = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "生成评价（1）" }).click();
  const imageAndText = await updated;
  expect(imageAndText.headers()["content-type"]).toContain("multipart/form-data");
  expect((await readDraftRequest(imageAndText)).payload).toEqual({
    ...materials, variation: 1, customerNote: text, experienceDetails: [detail],
  });
  await expect(editor).toHaveValue(withText);
  await page.getByRole("button", { name: "修改素材" }).click();
  await photo.getByRole("button", { name: "移除图片" }).click();
  await expect(photo.getByRole("img")).toHaveCount(0);
  await expect(note).toHaveValue(text);
  await mockNextDraft(page, "等位时间有点久，味道偏咸。");
  const withoutPhoto = page.waitForRequest("**/api/generate");
  await generate.click();
  expect((await withoutPhoto).postDataJSON().payload).toEqual({ ...materials, variation: 1, customerNote: text });
  await page.getByRole("button", { name: "修改素材" }).click();
  const submitted = page.waitForRequest(r => r.url().endsWith("/api/shop-visits/" + card) && Boolean(r.postDataJSON()?.feedback));
  await page.getByRole("button", { name: "仅发送给商家" }).click();
  expect((await submitted).postDataJSON().feedback).toEqual({
    contentKind: "original", score: 1, text, itemId: null, tagIds: [],
  });
  await expect(page.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
  expect(generateRequests.read()).toBe(5);
  expect(visionRequests).toHaveLength(0);
  generateRequests.stop();
});

/** 只有话题时返回待确认的感受。 */
async function suggestNext(page: Page, suggestions: string[]): Promise<void> {
  await page.route("**/api/generate", async route => {
    const { requestId } = await readDraftRequest(route.request());
    const draft = { kind: "review_suggestions", requestId, suggestions };
    await route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ type: "result", draft }) + "\n" });
  }, { times: 1 });
}

test("窄屏完整展示多段感受，点选和取消不发请求，确认后合成再换稿", async ({ page, card }) => {
  const requests = trackGenerateRequests(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/t/${card}/experience`);
  const generate = page.getByRole("button", { name: "AI 帮我写评价" });
  const note = page.getByRole("textbox", { name: "补充感受" });
  const item = page.getByRole("button", { name: /红烧牛肉面/ });
  await expect(page.getByRole("heading", { name: "这次体验怎么样？" })).toBeVisible();
  await expect(note).toBeVisible();
  await item.click();
  await expect(generate).toBeDisabled();
  for (const stars of [1, 2, 3, 4, 5]) {
    await page.getByRole("button", { name: stars + " 星", exact: true }).click();
    await expect(item).toHaveAttribute("aria-pressed", "true");
    await expect(generate).toBeEnabled();
  }
  expect(requests.read()).toBe(0);
  const choices = [
    "我就喜欢吃有点嚼劲的面，这碗面的软硬刚好合我口味。慢慢吃到最后几口，面条也没泡软，还是挺筋道的。",
    "面条太软了，我还是喜欢稍微有点嚼劲的。",
    "汤喝起来有点咸，要是能再清淡一点就更合我的口味了。",
    "这碗面的汤有点淡，我更喜欢味道浓一点的。",
  ];
  expect(countGraphemes(choices[0])).toBeGreaterThan(40);
  await suggestNext(page, choices);
  const first = page.waitForRequest("**/api/generate");
  await generate.click();
  const supplement = page.getByRole("region", { name: "补充真实感受" });
  const [chewy, soft, salty, mild] = choices.map(name => supplement.getByRole("button", { name, exact: true }));
  await expect(supplement).toContainText("哪些符合你的感受？");
  await expect(note).toHaveValue("");
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  await chewy.click();
  await expect(chewy).toHaveAttribute("aria-pressed", "true");
  await expect(chewy).toHaveText(choices[0]);
  await expect.poll(() => supplement.evaluate(section => {
    const fits = (element: HTMLElement) =>
      element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight;
    return document.documentElement.scrollWidth <= window.innerWidth &&
      [...section.querySelectorAll<HTMLElement>("button, button span:not([aria-hidden])")].every(fits);
  })).toBe(true);
  await expect(editor).toHaveCount(0);
  await mild.click();
  await expect(mild).toHaveAttribute("aria-pressed", "true");
  await salty.click();
  await expect(mild).toHaveAttribute("aria-pressed", "true");
  await mild.click();
  await expect(mild).toHaveAttribute("aria-pressed", "false");
  await expect(soft).toHaveAttribute("aria-pressed", "false");
  await expect(chewy).toHaveAttribute("aria-pressed", "true");
  await salty.click();
  await expect(salty).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "生成评价（1）" })).toBeEnabled();
  await salty.click();
  await expect(editor).toHaveCount(0);
  await expect(note).toHaveValue("");
  expect(requests.read()).toBe(1);
  const text = "面条的软硬正合我意，吃到最后都挺筋道的，就是汤能再淡一点就好了。";
  await mockNextDraft(page, text, { stream: true });
  const confirm = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "生成评价（2）" }).click();
  const { requestId, payload } = await readDraftRequest(await confirm);
  const materials = { score: 5, itemId: "beef_noodle" };
  expect(requestId).not.toBe((await readDraftRequest(await first)).requestId);
  expect(payload).toMatchObject({ ...materials, variation: 1, experienceDetails: [choices[0], choices[2]] });
  expect(payload).not.toHaveProperty("previousDraft");
  expect(JSON.stringify(payload)).not.toContain(choices[1]);
  expect(JSON.stringify(payload)).not.toContain(choices[3]);
  await expect(editor).toHaveValue(text);
  expect(requests.read()).toBe(2);
  await page.getByRole("button", { name: "修改素材" }).click();
  await expect(chewy).toHaveAttribute("aria-pressed", "true");
  await expect(salty).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "查看评价草稿" }).click();
  await expect(editor).toHaveValue(text);
  expect(requests.read()).toBe(2);
  const rewritten = "汤对我来说咸了些，面条倒是正合我口味，最后几口吃着也挺有嚼劲。";
  await mockNextDraft(page, rewritten, { stream: true });
  const next = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "换一版" }).click();
  const rewritePayload = (await readDraftRequest(await next)).payload;
  expect(rewritePayload).toMatchObject({ ...materials, variation: 2, previousDraft: text });
  expect(rewritePayload).not.toHaveProperty("experienceDetails");
  await expect(editor).toHaveValue(rewritten);
  expect(requests.read()).toBe(3);
  requests.stop();
});

test("手机短句紧凑多选，失败可改单选重试，修改素材后原话和勾选一起成稿", async ({ page, card }) => {
  const requests = trackGenerateRequests(page);
  await page.goto(`/t/${card}/experience`);
  await page.getByRole("button", { name: "4 星" }).click();
  await page.getByRole("button", { name: /红烧牛肉面/ }).click();
  const choices = ["环境有点拥挤", "菜品味道正宗", "上菜挺快", "分量足"];
  await suggestNext(page, choices);
  await page.getByRole("button", { name: "AI 帮我写评价" }).click();
  const supplement = page.getByRole("region", { name: "补充真实感受" });
  await expect(supplement.getByText("可多选", { exact: true })).toBeVisible();
  const options = choices.map(name => supplement.getByRole("button", { name, exact: true }));
  for (const option of options) await option.click();
  // 短选项在常用手机和桌面视口均保持两列，选中时仍有足够的触控面积。
  const viewport = page.viewportSize()!;
  for (const size of [{ width: 1440, height: 970 }, viewport]) {
    await page.setViewportSize(size);
    await expect.poll(() => supplement.getByRole("button").evaluateAll(buttons => {
      const boxes = buttons.map(button => button.getBoundingClientRect());
      return boxes[0].top === boxes[1].top && boxes[1].bottom < boxes[2].top && boxes[2].top === boxes[3].top &&
        boxes.every(box => box.height >= 44 && box.left >= 0 && box.right <= window.innerWidth);
    })).toBe(true);
  }
  expect(requests.read()).toBe(1);
  await page.route("**/api/generate", route => route.fulfill({
    status: 504, json: { code: "model_timeout", error: "超时" },
  }), { times: 1 });
  const failure = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "生成评价（4）" }).click();
  expect((await readDraftRequest(await failure)).payload.experienceDetails).toEqual(choices);
  await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
  for (const option of options) await expect(option).toHaveAttribute("aria-pressed", "true");
  for (const option of options.slice(1)) await option.click();
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  await expect(editor).toHaveCount(0);
  const text = "店里感觉有点挤。";
  await mockNextDraft(page, text);
  const retry = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "生成评价（1）" }).click();
  expect((await readDraftRequest(await retry)).payload).toMatchObject({
    score: 4, variation: 1, experienceDetails: [choices[0]],
  });
  await expect(editor).toHaveValue(text);
  expect(requests.read()).toBe(3);

  await page.getByRole("button", { name: "修改素材" }).click();
  await options[1].click();
  const customerNote = "靠窗那桌还挺亮堂。";
  await page.getByRole("textbox", { name: "补充感受" }).fill(customerNote);
  for (const option of options.slice(0, 2)) await expect(option).toHaveAttribute("aria-pressed", "true");
  expect(requests.read()).toBe(3);
  const combined = "菜的味道挺正宗，靠窗那桌也亮堂，就是坐着有点挤。";
  await mockNextDraft(page, combined, { stream: true });
  const confirm = page.waitForRequest("**/api/generate");
  await page.getByRole("button", { name: "生成评价（2）" }).click();
  const { payload } = await readDraftRequest(await confirm);
  expect(payload).toMatchObject({ customerNote, experienceDetails: choices.slice(0, 2), variation: 1 });
  expect(payload).not.toHaveProperty("previousDraft");
  await expect(editor).toHaveValue(combined);
  expect(requests.read()).toBe(4);
  requests.stop();
});

/** 提供保持打开的响应流，让浏览器在首段到达与请求结束之间触发真实取消。 */
async function holdDraftStream(page: Page, text: string): Promise<void> {
  await page.evaluate(/** 只替换下一次生成请求，不影响访问上报、店内反馈等请求。 */ preview => {
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      if (!String(input).endsWith("/api/generate")) return fetch(input, init);
      window.fetch = fetch;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "preview", text: preview }) + "\n"));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        },
      });
      return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
    };
  }, text);
}

test("取消流式初稿可保留素材重试，换稿取消不覆盖已编辑文字", async ({ page, card }) => {
  await page.goto(`/t/${card}/experience`);
  await page.getByRole("button", { name: "3 星" }).click();
  const note = page.getByRole("textbox", { name: "补充感受" });
  const editor = page.getByRole("textbox", { name: "可编辑评价草稿" });
  const generate = page.getByRole("button", { name: "AI 帮我写评价" });
  const cancel = page.getByRole("button", { name: "取消生成" });
  const original = "等了好久，没听到叫号。";
  await note.fill(original);
  const partial = "等了好久";
  await holdDraftStream(page, partial);
  await generate.click();
  await expect(editor).toHaveValue(partial);
  await expect(editor).not.toBeEditable();
  await expect(page.getByRole("button", { name: /复制|仅发送给商家/ }).and(page.locator(":enabled"))).toHaveCount(0);
  await cancel.click();
  await expect(editor).toHaveCount(0);
  await expect(note).toHaveValue(original);

  const finished = "等了好长时间，一直没听到叫号。";
  await mockNextDraft(page, finished, { stream: true });
  await generate.click();
  await expect(editor).toHaveValue(finished);
  const edited = "一直没听到叫号，等了快半小时。";
  await editor.fill(edited);
  await holdDraftStream(page, "生成中的内容");
  await page.getByRole("button", { name: "换一版" }).click();
  await page.getByRole("button", { name: "生成并替换" }).click();
  await cancel.click();
  await expect(editor).toHaveValue(edited);
  await expect(editor).toBeEditable();
});
