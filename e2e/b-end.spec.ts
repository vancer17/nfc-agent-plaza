/**
 * B 端广场、顾客评价和工作台的浏览器回归。
 *
 * 通过用户可见的入口验证导航、入口访问、断点布局和焦点。
 */
import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "./fixtures";
import type { ShopConfig } from "../src/domain/shops";
import { reviewReady } from "../test/fixtures/review";

const directoryPath = "/agents/experience-assistant";

/** 用已登录的经营 API 准备本用例独有的店和点位。 */
async function registerStore(page: Page, title: string, active = true): Promise<ShopConfig> {
  const name = title + "-" + randomUUID().slice(0, 8);
  const response = await page.request.post("/api/merchant/shops", { data: { name, category: "restaurant" } });
  expect(response.status()).toBe(201);
  const { shop }: { shop: ShopConfig } = await response.json();
  test.info().annotations.push({ type: "createdShop", description: shop.merchant.id });
  const point = { ...shop.cards[0], pointLabel: "一楼前台" };
  const second = { ...point, cardId: "", pointId: randomUUID(), pointLabel: "临窗桌台" };
  return saveStore(page, { ...shop, status: active ? "active" : "draft", enabledApps: active ? ["a1"] : [], cards: [point, second] });
}

/** 保存店铺配置后使用服务端分配的入口短码和新版本。 */
async function saveStore(page: Page, shop: ShopConfig): Promise<ShopConfig> {
  const response = await page.request.put("/api/merchant/shops/" + shop.merchant.id, { data: reviewReady(shop) });
  expect(response.ok()).toBe(true);
  return (await response.json()).shop;
}

/** 用例结束后暂停该经营者的门店，防止测试记录影响之后的公共目录。 */
test.afterEach(async ({ page }) => {
  const ids = new Set(test.info().annotations.filter((entry) => entry.type === "createdShop").map((entry) => entry.description));
  if (!ids.size) return;
  const result = await page.request.get("/api/merchant/shops");
  expect(result.ok()).toBe(true);
  const { shops }: { shops: ShopConfig[] } = await result.json();
  for (const shop of shops.filter((shop) => ids.has(shop.merchant.id) && shop.status === "active")) {
    await saveStore(page, { ...shop, status: "paused" });
  }
});

test("搜索支持能力与已配置的门店场景", async ({ page }) => {
  const registered = await registerStore(page, "山间餐厅");
  const keyword = registered.merchant.name;
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "搜索 Agent" });
  await expect(page.getByRole("article")).toHaveCount(9);
  await expect(page.getByRole("heading", { name: "A1 到店评价" })).toBeVisible();
  await input.fill("经营诊断");
  await input.press("Enter");
  await expect(page.getByRole("heading", { name: "B1 经营诊断" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "A1 到店评价" })).toHaveCount(0);
  await input.fill(keyword);
  await input.press("Enter");
  await expect(page).toHaveURL((url) => url.pathname === "/" && url.searchParams.get("q") === keyword);
  await expect(input).toBeFocused();
  await page.reload();
  await expect(input).toHaveValue(keyword);
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.getByRole("article").filter({ has: page.getByRole("heading", { name: "A1 到店评价" }) })
    .getByRole("link", { name: "打开应用" }).click();
  await expect(page).toHaveURL(directoryPath + "?from=workspace");
  await page.goBack();
  await expect(input).toHaveValue(keyword);
  await input.fill("本目录没有这个 Agent");
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === keyword);
  await page.getByRole("button", { name: "清空搜索" }).click();
  await expect(page).toHaveURL("/");
  await expect(input).toHaveValue("");
  await expect(page.getByRole("article")).toHaveCount(9);
  await input.fill("面馆");
  await input.press("Enter");
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === "面馆");
  await page.getByRole("link", { name: "返回 AI 超市首页" }).click();
  await expect(page).toHaveURL("/");
  await expect(input).toHaveValue("");
});

test("搜索焦点沿外框显示，键盘可单独定位提交按钮", async ({ page }) => {
  await page.goto("/");
  const group = page.getByRole("search");
  const input = group.getByRole("textbox");
  const submit = group.getByRole("button");
  await input.hover();
  await expect(input).not.toBeFocused();
  await expect(group).toHaveCSS("outline-style", "none");
  await input.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveCSS("outline-style", "none");
  await expect(group).toHaveCSS("outline-style", "solid");
  await input.press("Tab");
  await expect(submit).toBeFocused();
  await expect(submit).toHaveCSS("outline-style", "solid");
  await expect(group).toHaveCSS("outline-style", "none");
  await submit.press("Shift+Tab");
  await expect(input).toBeFocused();
  await expect(group).toHaveCSS("outline-style", "solid");
});

/** 等待四张配准图层就绪，使桌面和手机截图都包含完整折页。 */
async function waitForFoldImages(page: Page): Promise<void> {
  const layers = page.locator("[data-hero-scene] img[data-hero-layer]");
  await expect.poll(() => layers.evaluateAll((images) =>
    images.map((image) => image.getAttribute("data-hero-layer")),
  )).toEqual(["base", "rear", "front", "foreground"]);
  await layers.evaluateAll((images) =>
    Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
  );
}

/** 在浏览器合成后的变换矩阵中读取卡片的实际位移。 */
function layerOffset(layer: Locator): Promise<{ x: number; y: number }> {
  return layer.evaluate((element) => {
    const transform = getComputedStyle(element).transform;
    const matrix = new DOMMatrixReadOnly(transform === "none" ? undefined : transform);
    return { x: matrix.m41, y: matrix.m42 };
  });
}

test("两张能力卡随指针展开与收拢，离开或减少动效时归位", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await waitForFoldImages(page);
  const scene = page.locator("[data-hero-scene]");
  const base = scene.locator('[data-hero-layer="base"]');
  const rear = scene.locator('[data-hero-layer="rear"]');
  const front = scene.locator('[data-hero-layer="front"]');
  const foreground = scene.locator('[data-hero-layer="foreground"]');
  const bounds = await scene.boundingBox();
  if (!bounds) throw new Error("主视觉未显示");
  const upperRight = { x: bounds.width * 0.9, y: bounds.height * 0.1 };
  const lowerLeft = { x: bounds.width * 0.1, y: bounds.height * 0.9 };
  const search = page.getByRole("textbox", { name: "搜索 Agent" });

  await scene.hover({ position: upperRight });
  await expect(async () => {
    const near = await layerOffset(front);
    const far = await layerOffset(rear);
    expect(near.x).toBeGreaterThan(2);
    expect(near.y).toBeLessThan(-1);
    expect(far.x).toBeGreaterThan(0);
    expect(far.x).toBeLessThan(near.x);
    expect(far.y).toBeLessThan(0);
    expect(far.y).toBeGreaterThan(near.y);
  }).toPass({ timeout: 5_000 });
  await expect(base).toHaveCSS("transform", "none");
  await expect(foreground).toHaveCSS("transform", "none");
  await scene.hover({ position: lowerLeft });
  await expect.poll(async () => (await layerOffset(front)).x).toBeLessThan(-0.5);
  await expect.poll(async () => (await layerOffset(rear)).x).toBeLessThan(0);

  await search.hover();
  await expect(front).toHaveCSS("transform", "none");
  await expect(rear).toHaveCSS("transform", "none");
  await expect(search).not.toBeFocused();
  await scene.hover({ position: upperRight });
  await expect.poll(async () => (await layerOffset(front)).x).toBeGreaterThan(2);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(front).toHaveCSS("transform", "none");
  await expect(rear).toHaveCSS("transform", "none");
  await scene.hover({ position: lowerLeft });
  await expect(front).toHaveCSS("transform", "none");
  await expect(rear).toHaveCSS("transform", "none");

  await page.getByRole("link", { name: "工作台", exact: true }).click();
  await page.getByRole("navigation", { name: "工作台导航" })
    .getByRole("link", { name: "数据触点" }).click();
  await expect(page.getByRole("heading", { name: "数据触点", level: 1 })).toBeVisible();
});

test.describe("手机主视觉的触控行为", () => {
  test.use({ hasTouch: true, isMobile: true, reducedMotion: "no-preference", viewport: { width: 390, height: 844 } });

  test("手指从主视觉上滑时页面自然滚动，两张能力卡静止", async ({ page, context }) => {
    await page.goto("/");
    const scene = page.locator("[data-hero-scene]");
    const rear = scene.locator('[data-hero-layer="rear"]');
    const front = scene.locator('[data-hero-layer="front"]');
    const bounds = await scene.boundingBox();
    if (!bounds) throw new Error("移动端主视觉未显示");
    const x = bounds.x + bounds.width * 0.75;
    const y = bounds.y + bounds.height * 0.75;
    const touch = await context.newCDPSession(page);
    try {
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (const distance of [24, 56, 92, 140]) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - distance }] });
        await expect(front).toHaveCSS("transform", "none");
        await expect(rear).toHaveCSS("transform", "none");
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    } finally {
      await touch.detach();
    }
  });
});

test("浏览目录、切换门店不计访问，打开入口只计入对应点位", async ({ page }) => {
  const shop = await registerStore(page, "计数面馆");
  const { id, name } = shop.merchant;
  const countsUrl = "/merchant/touchpoints?shop=" + id;
  await page.goto("/");
  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "A1 到店评价" }) });
  await card.getByRole("link", { name: "打开应用" }).click();
  const location = page.getByRole("article").filter({ has: page.getByRole("heading", { name }) });
  await expect(location.getByRole("link")).toHaveCount(2);
  await page.goto(countsUrl);
  const first = page.getByRole("row", { name: /一楼前台/ });
  const second = page.getByRole("row", { name: /临窗桌台/ });
  await expect(first.getByRole("cell").last()).toHaveText("0");
  await expect(second.getByRole("cell").last()).toHaveText("0");

  await page.goto(directoryPath);
  const visit = page.waitForResponse((r) => r.url().endsWith("/api/shop-visits/" + shop.cards[1].cardId) && r.ok());
  await location.getByRole("link", { name: /临窗桌台/ }).click();
  await visit;
  await expect(page.getByRole("heading", { name: "这次体验怎么样？" })).toBeVisible();
  await page.goto(countsUrl);
  await expect(first.getByRole("cell").last()).toHaveText("0");
  await expect(second.getByRole("cell").last()).toHaveText("1");
  await saveStore(page, { ...shop, cards: [shop.cards[0]] });
  await page.reload();
  await expect(second).toContainText("已移除的点位");
  await expect(second).toContainText(name);
  await expect(second.getByRole("cell").last()).toHaveText("1");
});

test("登记和启停决定公开目录与旧点位链接的可用性", async ({ page, browser }) => {
  const draft = await registerStore(page, "登记酒店", false);
  const { name } = draft.merchant;
  const guest = await browser.newPage({ baseURL: String(test.info().project.use.baseURL) });
  try {
    await guest.goto(directoryPath);
    const title = guest.getByRole("heading", { name, exact: true });
    await expect(title).toHaveCount(0);
    const enabled = await saveStore(page, { ...draft, status: "active", enabledApps: ["a1"] });
    await guest.reload();
    await expect(title).toBeVisible();
    const href = "/t/" + enabled.cards[0].cardId + "/experience";
    await guest.locator(`a[href="${href}"]`).click();
    await expect(guest.getByRole("heading", { name: "这次体验怎么样？" })).toBeVisible();
    await saveStore(page, { ...enabled, status: "paused" });
    await guest.reload();
    await expect(guest.getByRole("button", { name: "5 星" })).toHaveCount(0);
    await guest.goto(directoryPath);
    await expect(title).toHaveCount(0);
    await expect(guest.getByRole("heading", { name: "槐序面馆" })).toHaveCount(0);
  } finally { await guest.close(); }
});

test("顾客反馈在摘要和详情保留原文，门店与类型筛选可切换、刷新和回退", async ({ page, browser }) => {
  const shop = await registerStore(page, "反馈面馆");
  const other = await registerStore(page, "同业面馆");
  const guest = await browser.newPage({ baseURL: String(test.info().project.use.baseURL) });
  const comment = "希望下次能早点送来餐具。";
  try {
    await guest.goto("/t/" + shop.cards[0].cardId + "/experience");
    await guest.getByRole("button", { name: "2 星" }).click();
    await guest.getByRole("textbox").fill(comment);
    await guest.getByRole("button", { name: "仅发送给商家", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
    await expect(guest.locator('a[href*="/merchant"]')).toHaveCount(0);
  } finally { await guest.close(); }

  await page.goto("/merchant?shop=" + shop.merchant.id);
  await expect(page.getByRole("link", { name: "打开经营诊断" })).toHaveAttribute("href", "/agents/operation-diagnosis?shop=" + shop.merchant.id);
  const metric = page.getByRole("region", { name: "经营指标" }).getByRole("article").filter({ hasText: "顾客原文" });
  await expect(metric.locator("strong")).toHaveText("1");
  await page.getByRole("link", { name: "查看全部反馈" }).click();
  await expect(page.getByLabel("门店范围")).toHaveValue(shop.merchant.id);
  const filters = page.getByRole("navigation", { name: "按反馈类型筛选" });
  await filters.getByRole("link", { name: /顾客原文/ }).click();
  const internal = (url: URL) => url.pathname === "/merchant/reviews" && url.searchParams.get("type") === "internal" && url.searchParams.get("shop") === shop.merchant.id;
  await expect(page).toHaveURL(internal);
  await page.reload();
  const summary = page.getByRole("article").filter({ hasText: "一楼前台" });
  await expect(summary.getByText(comment, { exact: true })).toBeVisible();
  await summary.getByRole("button", { name: "查看详情" }).click();
  const drawer = page.getByRole("dialog", { name: "反馈详情" });
  await expect(drawer.getByText(comment, { exact: true })).toBeVisible();
  await expect(drawer).toContainText(shop.merchant.name);
  await page.keyboard.press("Escape");
  await expect(summary.getByRole("button", { name: "查看详情" })).toBeFocused();
  await filters.getByRole("link", { name: /已确认草稿/ }).click();
  await expect(page.getByText(comment, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "查看全部类型" })).toHaveAttribute("href", "/merchant/reviews?shop=" + shop.merchant.id);
  await page.goBack();
  await expect(page).toHaveURL(internal);
  await expect(page.getByText(comment, { exact: true })).toHaveCount(1);
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name: "数据触点" }).click();
  await expect(page).toHaveURL(url => url.pathname === "/merchant/touchpoints" && url.searchParams.get("shop") === shop.merchant.id);
  await expect(page.getByRole("heading", { name: "数据触点", level: 1 })).toBeVisible();
  await expect(page.getByLabel("门店范围")).toHaveValue(shop.merchant.id);
  await expect(page.getByRole("link", { name: "管理点位" })).toHaveAttribute("href", "/merchant/stores/" + shop.merchant.id + "#store-entries");
  await page.goBack();
  await expect(page).toHaveURL(internal);
  await page.getByLabel("门店范围").selectOption(other.merchant.id);
  await expect(page).toHaveURL(url => url.searchParams.get("shop") === other.merchant.id && url.searchParams.get("type") === "internal");
  await expect(page.getByText(comment, { exact: true })).toHaveCount(0);
});

test("卡片与到店评价共用一个入口访问，新开的 A1 门店只显示已开通的顾客服务", async ({ page }) => {
  const shop = await registerStore(page, "入口面馆");
  const point = shop.cards[0];
  const visit = page.waitForResponse((r) => r.url().endsWith("/api/shop-visits/" + point.cardId) && r.ok());
  await page.goto("/t/" + point.cardId);
  await visit;
  await expect(page.getByRole("heading", { name: shop.merchant.name })).toBeVisible();
  await expect(page.getByRole("link", { name: /AI 帮我出片/ })).toHaveCount(0);
  await expect(page.locator('a[href*="/merchant"]')).toHaveCount(0);
  await page.getByRole("link", { name: /写到店评价/ }).click();
  await expect(page.getByRole("button", { name: "3 星" })).toBeVisible();
  await page.goto("/merchant/touchpoints?shop=" + shop.merchant.id);
  const counts = page.getByRole("row", { name: /一楼前台/ }).getByRole("cell").last();
  await expect(counts).toHaveText("1");
  expect((await page.request.get("/api/a2/library?cardId=" + point.cardId)).status()).toBe(404);
});

test("手机可按真实类型查阅项目，长资料可展开且浏览不重复计入到访", async ({ page }) => {
  const shop = await registerStore(page, "项目筛选小馆");
  const items: ShopConfig["items"] = Array.from({ length: 7 }, (_, i) => ({
    id: randomUUID(), merchantId: shop.merchant.id, type: i === 6 ? "room" : "dish",
    name: i === 6 ? "临水包厢" : "家常菜品" + (i + 1), description: "仅供生成离线标签",
  }));
  const address = "青禾路沿街商业区".repeat(20);
  const name = "青禾".repeat(40);
  const pointLabel = "临窗".repeat(40);
  const updated = await saveStore(page, { ...shop, items, enabledApps: ["a1", "a2"],
    merchant: { ...shop.merchant, name, address, businessHours: "午餐与晚餐时间以店内公告为准".repeat(6) },
    cards: shop.cards.map((card, index) => index ? card : { ...card, pointLabel }),
  });
  await page.setViewportSize({ width: 320, height: 568 });
  const visits: string[] = [];
  page.on("request", req => { if (req.url().includes("/api/shop-visits/")) visits.push(req.url()); });
  const recorded = page.waitForResponse(r => r.url().includes("/api/shop-visits/") && r.ok());
  const response = await page.goto("/t/" + updated.cards[0].cardId);
  await recorded;
  expect(await response!.text()).not.toContain("仅供生成离线标签");
  await expect(page.getByRole("link", { name: "写到店评价" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("link", { name: "AI 帮我出片" })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const sections = page.getByRole("navigation", { name: "本店栏目" });
  await sections.getByRole("link", { name: "门店信息" }).click();
  await expect(page.getByRole("region", { name: "门店信息" }).getByText(address, { exact: true })).toBeVisible();
  await sections.getByRole("link", { name: "本店项目" }).click();
  const catalog = page.getByRole("region", { name: "本店项目" });
  await expect(catalog.getByText("临水包厢")).toHaveCount(0);
  await catalog.getByRole("button", { name: "查看全部 7 项" }).click();
  await expect(catalog.getByText("临水包厢")).toBeVisible();
  await catalog.getByRole("button", { name: "空间", exact: true }).click();
  await expect(catalog.getByText(/家常菜品/)).toHaveCount(0);
  await expect(catalog.getByText("临水包厢")).toBeVisible();
  await expect(catalog.getByRole("button", { name: /临水包厢/ })).toHaveCount(0);
  expect(visits).toHaveLength(1);
});

test("草稿按当前表单预览，仅开出片时仍能浏览已发布项目", async ({ page, browser }) => {
  let shop = await registerStore(page, "入口预览馆", false);
  const item = { id: randomUUID(), merchantId: shop.merchant.id, name: "秋日私房菜", type: "dish" as const, description: "仅供离线标签使用" };
  shop = await saveStore(page, { ...shop, enabledApps: ["a1", "a2"], items: [item] });
  const href = "/t/" + shop.cards[1].cardId;
  expect((await page.request.get(href)).status()).toBe(404);
  const visits: string[] = [];
  page.on("request", req => { if (req.url().includes("/api/shop-visits/")) visits.push(req.url()); });
  await page.goto("/merchant/stores/" + shop.merchant.id);
  const draftName = "尚未保存的新店名";
  await page.getByLabel("门店名称", { exact: true }).fill(draftName);
  await page.getByRole("button", { name: "预览门店首页" }).click();
  const preview = page.getByRole("dialog", { name: "门店首页预览" });
  await expect(preview).toContainText("未保存");
  await expect(preview.getByRole("heading", { name: draftName })).toBeVisible();
  await preview.getByLabel("预览入口").selectOption(shop.cards[1].pointId);
  await expect(preview.getByText("当前点位 · 临窗桌台", { exact: true })).toBeVisible();
  await preview.getByRole("button", { name: "手机", exact: true }).click();
  await expect(preview.getByRole("button", { name: "写到店评价" })).toBeDisabled();
  await expect(preview.getByRole("button", { name: "AI 帮我出片" })).toBeDisabled();
  await expect(preview.locator('a[href^="/t/"]')).toHaveCount(0);
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await expect(page.getByRole("button", { name: "预览门店首页" })).toBeFocused();
  expect(visits).toEqual([]);

  shop = await saveStore(page, { ...shop, status: "active", enabledApps: ["a2"] });
  const guest = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const customer = await guest.newPage();
    const html = await customer.request.get(href);
    expect(html.status()).toBe(200);
    expect(await html.text()).not.toMatch(/仅供离线标签使用|尚未保存的新店名/);
    await customer.goto(href);
    await expect(customer.getByRole("heading", { name: shop.merchant.name })).toBeVisible();
    await expect(customer.getByText("当前点位 · 临窗桌台", { exact: true })).toBeVisible();
    await expect(customer.getByRole("link", { name: "AI 帮我出片" })).toHaveAttribute("href", href + "/video");
    await expect(customer.getByRole("link", { name: "写到店评价" })).toHaveCount(0);
    await expect(customer.getByRole("region", { name: "本店项目" }).getByText("秋日私房菜")).toBeVisible();
    await expect(customer.getByRole("heading", { name: "门店相册" })).toHaveCount(0);
    await expect(customer.getByRole("navigation", { name: "本店栏目" })).toHaveCount(0);
    await customer.goto("/agents/tap-video");
    const entry = customer.getByRole("article").filter({ has: customer.getByRole("heading", { name: shop.merchant.name }) });
    await expect(entry.getByRole("link")).toHaveCount(2);
    await expect(entry.getByRole("img")).toHaveCount(0);
    await expect(entry.getByRole("link", { name: /临窗桌台/ })).toHaveAttribute("href", "/agents/tap-video?card=" + shop.cards[1].cardId);
  } finally {
    await guest.close();
  }
});

test("工作台两组导航覆盖全部入口，高亮随切换、刷新和后退更新",
  /** 预置门店，验证诊断页补齐会话地址后，进入回复页仍能沿用同一经营范围。 */
  async ({ page }): Promise<void> => {
  const registered = await registerStore(page, "工作台导航");
  await page.goto("/");
  await page.getByRole("link", { name: "工作台", exact: true }).click();
  await expect(page).toHaveURL("/merchant");
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  const labels = ["到店评价", "碰卡出片", "碰入会", "碰卡 AI 店长", "经营诊断", "评价回复", "内容工作台", "经营总览", "门店管理", "门店监控", "顾客反馈", "数据触点"];
  await expect(nav.getByRole("link")).toHaveCount(labels.length);
  // 待确认数量与栏目名称分开读取。
  for (const [index, label] of labels.entries()) await expect(nav.getByRole("link").nth(index)).toHaveAccessibleName(label);
  await expect(nav.getByText("Agent 应用", { exact: true })).toBeVisible();
  await expect(nav.getByText("经营管理", { exact: true })).toBeVisible();
  const current = nav.locator('a[aria-current="page"]');
  await expect(current).toHaveText("经营总览");
  let diagnosisShop = "";
  for (const [label, route] of [
    ["到店评价", directoryPath + "?from=workspace"],
    ["门店管理", "/merchant/stores"],
    ["门店监控", "/merchant/monitor"],
    ["碰卡出片", "/agents/tap-video"],
    ["碰入会", "/agents/tap-member"],
    ["碰卡 AI 店长", "/agents/tap-manager"],
    ["经营诊断", "/agents/operation-diagnosis"],
    ["评价回复", "/agents/review-reply"],
    ["内容工作台", "/agents/content-workspace"],
    ["数据触点", "/merchant/touchpoints"],
    ["顾客反馈", "/merchant/reviews"],
  ]) {
    const destination = label === "评价回复" ? route + "?shop=" + diagnosisShop : route;
    const link = nav.getByRole("link", { name: label, exact: true });
    await expect(link).toHaveAttribute("href", destination);
    await link.click();
    if (label === "经营诊断") {
      diagnosisShop = registered.merchant.id;
      const scope = page.getByRole("combobox", { name: "门店范围" });
      await expect(scope).toBeVisible();
      await expect(scope.locator('option[value=""]')).toHaveText("所有门店");
      await expect(page).toHaveURL(/** 等待初始化完成再切店，避免选择被首轮重定向覆盖。 */
        (url: URL): boolean => url.pathname === route && url.searchParams.has("asOf"));
      if (await scope.inputValue() !== diagnosisShop) await scope.selectOption(diagnosisShop);
      await expect(page.getByRole("combobox", { name: "统计周期" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "区域经营", exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(
        /** 诊断页初始化时替换地址，避免只命中替换前的瞬时路径。 */
        (url: URL): boolean => url.pathname === route && url.searchParams.get("shop") === diagnosisShop &&
          url.searchParams.get("period") === "week" && url.searchParams.has("asOf"),
      );
    } else {
      await expect(page).toHaveURL(destination);
    }
    await expect(page.getByRole("heading", { name: label, level: 1, exact: true })).toBeVisible();
    await expect(current).toHaveAccessibleName(label);
  }
  await page.reload();
  await expect(current).toHaveText("顾客反馈");
  await page.goBack();
  await expect(current).toHaveText("数据触点");
  await expect(page.getByRole("heading", { name: "数据触点", level: 1 })).toBeVisible();
});

test("经营总览进入监控和顾客反馈保留同一门店，未配置网关时不加载视频", async ({ page }) => {
  const shop = await registerStore(page, "监控配置体验店");
  const suffix = "?shop=" + shop.merchant.id;
  await page.goto("/merchant" + suffix);
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  await nav.getByRole("link", { name: "门店监控" }).click();
  await expect(page).toHaveURL("/merchant/monitor" + suffix);
  await expect(page.getByRole("main").getByRole("alert")).toContainText("请联系管理员检查监控接入");
  await expect(page.locator("video")).toHaveCount(0);
  await nav.getByRole("link", { name: "顾客反馈" }).click();
  await expect(page).toHaveURL("/merchant/reviews" + suffix);
});

/** 仅返回固定机位和分屏，不提供视频源，避免监控交互回归依赖实际网关。 */
async function layoutStore(page: Page): Promise<string> {
  const shop = await registerStore(page, "监控布局体验店");
  const id = shop.merchant.id;
  const choices = ["入口", "店内"].map(/** 两个稳定的机位槽位。 */ (name, i) => ({
    id: "camera" + i, sourceId: "source" + i, name, enabled: true, group: "",
  }));
  await page.route("/api/merchant/shops/" + id + "/monitor", /** 每次读取均返回双路，其他布局只能来自草稿。 */ route => route.fulfill({ json: {
    config: { version: 1, layout: 2, cameras: choices, order: choices.map(/** 默认顺序。 */ c => c.id) },
    tree: { version: 0, groups: [], devices: choices.map(/** 默认显示所有机位。 */ ({ id, name }) => ({ id, name, groupId: null, hidden: false })) },
    sources: [],
  } }));
  return id;
}

test("监控布局可在历史导航和刷新后恢复，确认舍弃后不再带回", /** 同一标签页多次重建监控墙。 */ async ({ page }): Promise<void> => {
  const id = await layoutStore(page);
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  const four = page.getByRole("button", { name: "四宫格" });
  const overview = "/merchant?shop=" + id;
  page.on("dialog", /** 允许刷新，并在最后一次站内离开时确认舍弃。 */ async dialog => { await dialog.accept(); });
  await page.goto(overview);
  await nav.getByRole("link", { name: "门店监控" }).click();
  await four.click();
  await expect(four).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await expect(page).toHaveURL(overview);
  await page.goForward();
  await expect(four).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(four).toHaveAttribute("aria-pressed", "true");
  await nav.getByRole("link", { name: "顾客反馈" }).click();
  await expect(page).toHaveURL("/merchant/reviews?shop=" + id);
  await page.goBack();
  await expect(page.getByRole("button", { name: "双路" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "保存布局" })).toHaveCount(0);
});

test("登录后直接进入监控，分屏、全屏和设备树只改变监控区域", /** 核验切店、布局、菜单与导航保护。 */ async ({ page }) => {
  const id = await layoutStore(page);
  await page.goto("/merchant/monitor?shop=" + id);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  const wall = page.getByRole("region", { name: "实时监控" });
  const tree = page.getByRole("complementary", { name: "设备树" });
  await expect(wall).toBeVisible();
  await expect(tree).toBeVisible();
  await expect(button("锁定监控")).toHaveCount(0);
  await expect(page.getByText(/监控访问码/)).toHaveCount(0);
  await expect(button("热力图")).toHaveCount(0);
  await expect(page.locator("h1")).toHaveText("门店监控");
  await expect(page).toHaveURL(url => url.searchParams.get("shop") === id);
  await expect(page.getByRole("link", { name: "返回 AI 超市首页" })).toBeVisible();
  await expect(nav.locator('[aria-current="page"]')).toHaveText("门店监控");
  const initial = await wall.boundingBox();
  for (const layout of ["单路", "双路", "四宫格", "1 大 5 小", "九宫格"]) {
    await button(layout).click();
    await expect(button(layout)).toHaveAttribute("aria-pressed", "true");
    expect(await wall.boundingBox()).toEqual(initial);
  }
  await button("全屏").click();
  await expect(tree).toBeHidden();
  await button("退出全屏").click();
  await expect(tree).toBeVisible();
  await expect.poll(() => wall.boundingBox()).toEqual(initial);

  // 1024px 桌面仍有工作台导航，实际业务区已需要抽屉。
  await page.setViewportSize({ width: 1024, height: 720 });
  await expect(nav).toBeVisible();
  await expect(tree).toBeHidden();
  await button("机位列表").click();
  await button("02 店内").click();
  await expect(tree).toBeHidden();
  await expect(button("选择店内画面")).toHaveAttribute("aria-pressed", "true");
  const scope = page.getByRole("combobox", { name: "门店范围" });
  const prompts: string[] = [];
  page.on("dialog", /** 分别取消切店和站内跳转，保留当前布局。 */ async dialog => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await scope.selectOption("");
  await expect(scope).toHaveValue(id);
  await nav.getByRole("link", { name: "顾客反馈" }).click();
  expect(prompts).toEqual([expect.stringContaining("监控布局尚未保存"), expect.stringContaining("监控布局尚未保存")]);
  await expect(button("九宫格")).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 390, height: 844 });
  await button("更多操作").click();
  await expect(button("锁定监控")).toHaveCount(0);
  await expect(button("客流详情")).toHaveCount(0);
  await button("还原布局").click();
  await button("打开工作台导航").click();
  await nav.getByRole("link", { name: "顾客反馈" }).click();
  await expect(page).toHaveURL("/merchant/reviews?shop=" + id);
  await expect(wall).toHaveCount(0);
  expect(prompts).toHaveLength(2);
});

test("手机仅有一套工作台菜单，切换、收起和当前项均可用", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("link", { name: "工作台", exact: true }).click();
  const menu = page.getByRole("navigation", { name: "工作台导航" });
  const toggle = page.getByRole("button", { name: "打开工作台导航" });
  await expect(menu).toBeHidden();
  await toggle.click();
  await expect(menu).toHaveCount(1);
  await expect(menu.getByRole("link")).toHaveCount(12);
  await expect(menu.locator('a[aria-current="page"]')).toHaveText("经营总览");
  await menu.getByRole("link", { name: "内容工作台" }).click();
  await expect(page).toHaveURL("/agents/content-workspace");
  await expect(menu).toBeHidden();
  await toggle.click();
  await expect(menu.locator('a[aria-current="page"]')).toHaveText("内容工作台");
  await menu.getByRole("link", { name: "数据触点" }).click();
  await expect(page).toHaveURL("/merchant/touchpoints");
  await expect(menu).toBeHidden();
  await toggle.click();
  await expect(menu.locator('a[aria-current="page"]')).toHaveText("数据触点");
  await menu.getByRole("link", { name: "顾客反馈" }).click();
  await expect(page).toHaveURL("/merchant/reviews");
  await expect(menu).toBeHidden();
  await toggle.click();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(toggle).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

/** 辨认首页弧面与近白底色的细微差别。 */
const marketScreenshot = { fullPage: true, threshold: 0.04 };

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 900 }, { width: 900, height: 900 }]) {
  test(`宽度 ${viewport.width} 的首屏能找到 A1 且没有水平溢出`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const firstTitle = page.getByRole("heading", { name: "A1 到店评价" });
    await expect(firstTitle).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    if (viewport.width === 390) {
      await expect(page.locator('a[href="/agents/experience-assistant?from=workspace"]').filter({ hasText: "打开应用" })).toBeInViewport({ ratio: 1 });
      await waitForFoldImages(page);
      await expect(page).toHaveScreenshot("b-agent-market-mobile.png", marketScreenshot);
    }
  });
}

test("未登记门店的工作台与应用均为空", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "A1 到店评价" })).toBeVisible();
  await waitForFoldImages(page);
  await expect(page).toHaveScreenshot("b-agent-market.png", marketScreenshot);
  await page.locator('a[href="/agents/experience-assistant?from=workspace"]').filter({ hasText: "打开应用" }).click();
  await expect(page.getByText("暂无已开通到店评价的门店。")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(0);
  await expect(page).toHaveScreenshot("b-a1-scenes.png", { fullPage: true });
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  for (const [label, filename] of [
    ["碰卡出片", "b-a2-studio.png"],
    ["经营总览", "b-merchant-overview.png"],
    ["门店管理", "b-stores.png"],
    ["门店监控", "b-monitor.png"],
    ["数据触点", "b-touchpoints.png"],
    ["顾客反馈", "b-feedback-queue.png"],
  ]) {
    await nav.getByRole("link", { name: label }).click();
    await expect(page.getByRole("heading", { name: label, level: 1 })).toBeVisible();
    if (label === "碰卡出片") await expect(page.getByText("暂无已开通碰卡出片的门店。")).toBeVisible();
    if (label === "门店管理") await expect(page.getByText("尚未登记门店", { exact: true })).toBeVisible();
    await expect(page).toHaveScreenshot(filename, { fullPage: true });
  }
});

test("经营诊断资料空间保存门店原件，刷新后仍可检索和查看", async ({ page }) => {
  const shop = await registerStore(page, "周末预约体验店", false);
  await page.goto("/agents/operation-diagnosis?shop=" + shop.merchant.id);
  await expect(page).toHaveURL(url => url.searchParams.get("shop") === shop.merchant.id);
  await page.getByRole("button", { name: "资料空间", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "资料空间" });
  await panel.getByRole("button", { name: "当前门店", exact: true }).click();
  await panel.getByLabel("选择上传的资料文件").setInputFiles({
    name: "预约口径.md", mimeType: "text/markdown", buffer: Buffer.from("改期后完成的预约计为履约。"),
  });
  await expect(panel.getByRole("button", { name: /预约口径.md/ })).toBeVisible();
  await page.reload();await page.getByRole("button", { name: "资料空间", exact: true }).click();
  await panel.getByRole("searchbox", { name: "搜索资料空间" }).fill("预约口径");
  await panel.getByRole("button", { name: /预约口径.md/ }).click();
  await expect(panel.getByText("改期后完成的预约计为履约。")).toBeVisible();
  await expect(panel.getByRole("link", { name: "下载" })).toBeVisible();
  await panel.getByRole("button", { name: "关闭资料面板" }).click();
  await expect(page.getByRole("button", { name: "门店资料", exact: true })).toHaveCount(0);
});

/** 地图瓦片固定回执，Leaflet 的真实坐标、缩放与容器尺寸仍由浏览器绘制。 */
const mapTilePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJklEQVR4nGM0nxjGQEvARFPTRy0YtWDUglELRi0YtWDUglELqAYACnIBTi10gaUAAAAASUVORK5CYII=", "base64");

async function serveMapTiles(page: Page) {
  await page.route("https://tile.openstreetmap.org/**", route =>
    route.fulfill({ contentType: "image/png", body: mapTilePng }));
}

/** 用实际渲染的街道瓦片核对入口，避免仅凭有一个标记就误判门店位置正确。 */
async function expectMapAt(map: Locator, lat: number, lng: number) {
  await expect(map.locator(".leaflet-marker-icon")).toBeVisible();
  await expect.poll(() => map.locator("img.leaflet-tile").evaluateAll((tiles, point) => tiles.some(tile => {
    const match = (tile as HTMLImageElement).src.match(/\/(\d+)\/(\d+)\/(\d+)\.png/);
    if (!match) return false;
    const scale = 2 ** Number(match[1]);
    const x = Math.floor((point.lng + 180) / 360 * scale);
    const y = Math.floor((1 - Math.asinh(Math.tan(point.lat * Math.PI / 180)) / Math.PI) / 2 * scale);
    return Number(match[2]) === x && Number(match[3]) === y;
  }), { lat, lng })).toBe(true);
}

test("首页地图：封面首屏按需加载地图，点地址直接展开，独立大图保留焦点和比例尺", async ({ page, browser, baseURL }) => {
  test.setTimeout(75_000);
  let shop = await registerStore(page, "湖畔实景馆");
  const upload = await page.request.post("/api/merchant/shops/" + shop.merchant.id + "/photos", {
    multipart: { file: { name: "cover.png", mimeType: "image/png", buffer: mapTilePng } },
  });
  expect(upload.status(), await upload.text()).toBe(201);
  const { photo } = await upload.json();
  const address = "湖畔南街六号东门，沿门口人行道经过第一栋建筑后到达二楼入口接待处";
  const pin = { source: "manual", crs: "wgs84", label: "后台入口标记", lat: 30.142, lng: 120.265 } as const;
  shop = await saveStore(page, { ...shop, merchant: { ...shop.merchant, address, mapPin: pin },
    photos: [{ ...photo, cover: true, visible: true }] });
  const guest = await browser.newContext({ baseURL, viewport: { width: 1360, height: 900 }, reducedMotion: "reduce" });
  try {
    const customer = await guest.newPage();
    await serveMapTiles(customer);
    const visits: string[] = [];
    const adminRequests: string[] = [];
    const mapRequests: string[] = [];
    customer.on("request", req => {
      if (req.url().includes("/api/shop-map/") || req.url().startsWith("https://tile.openstreetmap.org/")) mapRequests.push(req.url());
      if (req.url().includes("/api/shop-visits/")) visits.push(req.url());
      if (req.url().includes("/api/merchant/")) adminRequests.push(req.url());
    });
    const recorded = customer.waitForResponse(res => res.url().includes("/api/shop-visits/") && res.ok());
    await customer.goto("/t/" + shop.cards[0].cardId);
    await recorded;
    const href = customer.url();
    const visitCount = visits.length;
    const hero = customer.locator("[data-media-mode]");
    const media = hero.locator("[data-store-media]");
    const addressButton = hero.getByRole("button", { name: new RegExp(address) });
    const tab = (name: string) => hero.getByRole("button", { name, exact: true });
    await expect(hero).toHaveAttribute("data-media-mode", "album");
    await expect(addressButton).toBeVisible();
    await expect(hero.locator("[data-map-mode], .leaflet-container")).toHaveCount(0);
    await expect(tab("展开门店位置地图")).toHaveCount(0);
    expect(mapRequests).toHaveLength(0);
    const service = hero.getByRole("link", { name: "写到店评价" });
    const initial = await service.boundingBox();
    const before = await media.boundingBox();
    await addressButton.click();
    await expect(hero).toHaveAttribute("data-media-mode", "expanded");
    await expectMapAt(hero, pin.lat, pin.lng);
    await tab("关闭地图").click();
    await expect(hero).toHaveAttribute("data-media-mode", "album");
    await expect(addressButton).toBeFocused();
    await tab("地图").click();
    await expectMapAt(hero, pin.lat, pin.lng);
    expect(await media.boundingBox()).toEqual(before);
    expect(await service.boundingBox()).toEqual(initial);
    const expand = tab("展开地图");
    await expand.click();
    const dialog = customer.getByRole("dialog", { name: "门店位置" });
    await expect(dialog).toBeVisible();
    await expectMapAt(dialog, pin.lat, pin.lng);
    await tab("放大地图比例尺").click();
    const enlargedTiles = hero.locator('img.leaflet-tile[src*="/17/"]');
    await expect.poll(() => enlargedTiles.count()).toBeGreaterThan(0);
    await dialog.hover();
    await customer.mouse.wheel(0, -140);
    await expect(hero).toHaveAttribute("data-media-mode", "expanded");
    await customer.keyboard.press("Escape");
    await expect(expand).toBeFocused();
    await expectMapAt(hero, pin.lat, pin.lng);
    await expect.poll(() => enlargedTiles.count()).toBeGreaterThan(0);
    await tab("封面").click();
    await expect(hero).toHaveAttribute("data-media-mode", "album");
    await expect(hero.locator("[data-map-mode], .leaflet-container")).toHaveCount(0);
    await expect(hero.getByRole("button", { name: /^相册/ })).toHaveCount(0);
    await expect(customer.getByRole("region", { name: "门店相册" })).toHaveCount(0);
    const fullCover = customer.getByRole("dialog", { name: "完整封面" });
    await tab("查看完整封面").click();
    await expect(fullCover).toBeVisible();
    await customer.goBack();
    await expect(fullCover).toHaveCount(0);
    await expect(tab("查看完整封面")).toBeFocused();
    await customer.setViewportSize({ width: 390, height: 844 });
    await expect(addressButton).toBeVisible();
    await expect(tab("展开门店位置地图")).toHaveCount(0);
    await expect(fullCover).toHaveCount(0);
    await addressButton.click({ trial: true });
    const mobile = await service.boundingBox();
    await addressButton.click();
    await expect(hero).toHaveAttribute("data-media-mode", "expanded");
    await expectMapAt(hero, pin.lat, pin.lng);
    await expect(dialog).toBeVisible();
    await tab("关闭地图").click();
    await expect(addressButton).toBeFocused();
    await expect(hero).toHaveAttribute("data-media-mode", "album");
    expect(await service.boundingBox()).toEqual(mobile);
    await expect.poll(() => customer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await tab("封面").click();
    await tab("地图").click();
    await expect(hero).toHaveAttribute("data-media-mode", "compact");
    await expect(customer).toHaveURL(href);
    expect(visits).toHaveLength(visitCount);
    expect(adminRequests).toEqual([]);
  } finally { await guest.close(); }
});

test("首页地图：无照片门店独立显示标注，顾客只看到已保存的位置或删除结果", async ({ page, browser, baseURL }) => {
  test.setTimeout(75_000);
  const oldPin = { source: "manual", crs: "wgs84", label: "旧入口", lat: 31.229, lng: 121.473 } as const;
  const nextPin = { lat: 30.142, lng: 120.265 };
  const a = await registerStore(page, "望江视频馆", false);
  const shop = await saveStore(page, { ...a, enabledApps: ["a2"], status: "active",
    merchant: { ...a.merchant, address: "临河路九号", mapPin: oldPin } });
  const b = await registerStore(page, "石桥会员馆", false);
  const other = await saveStore(page, { ...b, enabledApps: ["a3"], status: "active",
    merchant: { ...b.merchant, address: "", mapPin: { ...oldPin, lat: 25.04, lng: 102.71 } } });
  const guest = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  try {
    const customer = await guest.newPage();
    await serveMapTiles(customer);
    await serveMapTiles(page);
    const href = "/t/" + shop.cards[0].cardId;
    await customer.goto(href);
    const hero = customer.locator("[data-media-mode]");
    await expect(hero).toHaveAttribute("data-media-mode", "compact");
    await expectMapAt(hero, oldPin.lat, oldPin.lng);
    await expect(hero.getByRole("button", { name: /^相册/ })).toHaveCount(0);
    await expect(customer.getByRole("link", { name: "AI 帮我出片" })).toBeVisible();
    await customer.goto("/t/" + other.cards[0].cardId);
    await expectMapAt(hero, 25.04, 102.71);
    await expect(customer.getByRole("link", { name: "加入本店会员" })).toBeVisible();
    await customer.goto(href);
    const shopPath = "/api/merchant/shops/" + shop.merchant.id;
    await page.route("**" + shopPath + "/map-config", route => route.fulfill({ json: { baiduBrowserAk: null } }));
    await page.goto("/merchant/stores/" + shop.merchant.id);
    await page.getByRole("button", { name: "调整位置", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "标注门店入口" });
    await picker.getByText("输入已有坐标", { exact: true }).click();
    await picker.getByRole("textbox", { name: "经度、纬度" }).fill(nextPin.lng + "," + nextPin.lat);
    await picker.getByRole("button", { name: "查看位置" }).click();
    await picker.getByRole("button", { name: "确认门店入口" }).click();
    await page.getByRole("button", { name: "预览门店首页" }).click();
    const preview = page.getByRole("dialog", { name: "门店首页预览" });
    await preview.getByRole("button", { name: "手机", exact: true }).click();
    await expectMapAt(preview, nextPin.lat, nextPin.lng);
    await customer.reload();
    await expectMapAt(hero, oldPin.lat, oldPin.lng);
    await preview.getByRole("button", { name: "关闭预览" }).click();
    const save = async () => {
      const saved = page.waitForResponse(res => res.request().method() === "PUT" && new URL(res.url()).pathname === shopPath);
      await page.getByRole("button", { name: "保存修改", exact: true }).click();
      expect((await saved).status()).toBe(200);
    };
    await save();
    await customer.reload();
    await expectMapAt(hero, nextPin.lat, nextPin.lng);
    await page.getByRole("button", { name: "移除标注" }).click();
    await save();
    await customer.reload();
    await expect(customer.getByText("临河路九号", { exact: true })).toBeVisible();
    await expect(customer.locator(".leaflet-container")).toHaveCount(0);
    await expect(customer.getByRole("button", { name: "地图", exact: true })).toHaveCount(0);
  } finally { await guest.close(); }
});

test("首页地图：服务失败时保留地址和服务入口，重试后原位恢复", async ({ page, browser, baseURL }) => {
  const seed = await registerStore(page, "溪岸小店");
  const pin = { source: "manual", crs: "wgs84", label: "后门", lat: 29.867, lng: 121.544 } as const;
  const address = "溪岸路七号";
  const shop = await saveStore(page, { ...seed, merchant: { ...seed.merchant, address, mapPin: pin } });
  const guest = await browser.newContext({ baseURL });
  try {
    const customer = await guest.newPage();
    await serveMapTiles(customer);
    const path = "/api/shop-map/" + shop.cards[0].cardId;
    await customer.route("**" + path, route => route.fulfill({ status: 503, json: { error: "地图服务暂不可用" } }));
    await customer.goto("/t/" + shop.cards[0].cardId);
    const hero = customer.locator("[data-media-mode]");
    await expect(hero.getByText("地图暂不可用", { exact: true })).toBeVisible();
    await expect(hero.getByRole("link", { name: "写到店评价" })).toBeVisible();
    await expect(hero).toHaveAttribute("data-media-mode", "compact");
    await hero.getByRole("button", { name: address }).click();
    await expect(hero).toHaveAttribute("data-media-mode", "expanded");
    await customer.unroute("**" + path);
    await hero.getByRole("button", { name: "重试地图" }).click();
    await expectMapAt(hero, pin.lat, pin.lng);
    await expect(hero.locator("[data-map-status=ready]")).toBeVisible();
    await hero.getByRole("button", { name: "关闭地图" }).click();
    await expect(hero).toHaveAttribute("data-media-mode", "compact");
  } finally { await guest.close(); }
});

test("从工作台完成评价后，店名和返回入口都恢复原经营范围", async ({ page }) => {
  const { merchant, cards } = await registerStore(page, "工作台返回");
  const overview = "/merchant?shop=" + merchant.id;
  await page.goto(overview);
  for (const [index, width] of [1440, 390].entries()) {
    await page.setViewportSize({ width, height: 844 });
    if (width < 1024) await page.getByRole("button", { name: "打开工作台导航" }).click();
    await page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name: "到店评价" }).click();
    const article = page.getByRole("article").filter({ hasText: merchant.name });
    await article.getByRole("link", { name: new RegExp(cards[index].pointLabel) }).click();
    await expect(page).toHaveURL(url => url.pathname === directoryPath && url.searchParams.get("card") === cards[index].cardId);
    await page.reload();
    const progress = page.waitForRequest(req => req.url().endsWith("/api/shop-visits/" + cards[index].cardId)
      && req.method() === "POST" && !!req.postDataJSON()?.progress);
    await page.getByRole("button", { name: "2 星", exact: true }).click();
    expect((await progress).postDataJSON().progress.source).toBe("directory");
    await page.getByLabel("补充感受", { exact: true }).fill("排队时间有点长，希望能有提醒。");
    await page.getByRole("button", { name: "仅发送给商家", exact: true }).click();
    await expect(page.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
    const back = page.getByRole("link", { name: "返回工作台", exact: true });
    const brand = page.getByRole("region", { name: "当前点位" }).getByRole("link").filter({ hasText: merchant.name });
    await expect(back).toHaveAttribute("href", overview);
    await expect(brand).toHaveAttribute("href", overview);
    await (index ? brand : back).click();
    await expect(page).toHaveURL(overview);
  }
  await page.goto(directoryPath + "?card=" + cards[0].cardId);
  await expect(page).toHaveURL("/t/" + cards[0].cardId + "/experience");
  await expect(page.getByRole("link", { name: "返回本店" })).toHaveAttribute("href", "/t/" + cards[0].cardId);
});

test("编辑中的门店切换栏目需确认，关闭预览不修改工作台地址", async ({ page }) => {
  const shop = await registerStore(page, "未保存保护");
  const path = "/merchant/stores/" + shop.merchant.id;
  const item = { id: randomUUID(), merchantId: shop.merchant.id, name: "家常菜", type: "dish" as const, description: "" };
  await saveStore(page, { ...shop, items: [item], merchant: { ...shop.merchant, description: "门店简介".repeat(18) } });
  await page.goto(path);
  const input = page.getByLabel("门店名称", { exact: true });
  await input.fill("尚未保存的名称");
  await page.getByRole("button", { name: "预览门店首页" }).click();
  const preview = page.getByRole("dialog", { name: "门店首页预览" });
  await preview.getByRole("navigation", { name: "本店栏目" }).getByText("门店信息").click();
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await expect(page).toHaveURL(path);
  const exit = page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name: "经营总览" });
  let prompts = 0;
  page.on("dialog", async dialog => {
    prompts++;
    if (prompts === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  await exit.click();
  expect(prompts).toBe(1);
  await expect(page).toHaveURL(path);
  await expect(input).toHaveValue("尚未保存的名称");
  await exit.click();
  await expect(page).toHaveURL("/merchant?shop=" + shop.merchant.id);
  expect(prompts).toBe(2);
  await page.goBack();
  await expect(input).toHaveValue(shop.merchant.name);
  await expect(page.getByRole("button", { name: "恢复修改" })).toHaveCount(0);
});

test("工作台出片和入会的店名与返回按钮都回到原来筛选的经营总览", async ({ page }) => {
  const original = await registerStore(page, "原经营范围");
  const target = await registerStore(page, "只开通出片和入会");
  const photoResponse = await page.request.post("/api/merchant/shops/" + target.merchant.id + "/photos", {
    multipart: { file: { name: "cover.png", mimeType: "image/png", buffer: mapTilePng } },
  });
  expect(photoResponse.status()).toBe(201);
  const { photo } = await photoResponse.json();
  const shop = await saveStore(page, { ...target, enabledApps: ["a2", "a3"], photos: [{ ...photo, visible: true, cover: true }] });
  const overview = "/merchant?shop=" + original.merchant.id;
  await page.goto(overview);
  for (const [index, name] of ["碰卡出片", "碰入会"].entries()) {
    await page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name, exact: true }).click();
    const article = page.getByRole("article").filter({ hasText: shop.merchant.name });
    await expect(article.getByRole("img")).toBeVisible();
    await article.getByRole("link", { name: /一楼前台/ }).click();
    const back = page.getByRole("link", { name: "返回工作台", exact: true });
    const brand = page.getByRole("region", { name: "当前点位" }).getByRole("link", { name: shop.merchant.name, exact: true });
    await expect(back).toHaveAttribute("href", overview);
    await expect(brand).toHaveAttribute("href", overview);
    if (name === "碰入会") {
      await page.getByRole("button", { name: "今天第一次来", exact: true }).click();
      await page.getByRole("button", { name: "品质", exact: true }).click();
      await page.getByRole("button", { name: "确认加入", exact: true }).click();
      await expect(page.getByRole("link", { name: "返回门店列表" })).toHaveAttribute("href", "/agents/tap-member?shop=" + original.merchant.id);
    }
    await (index ? back : brand).click();
    await expect(page).toHaveURL(overview);
  }
  await page.goto(directoryPath + "?from=workspace&shop=invalid&card=" + original.cards[0].cardId);
  await expect(page.getByRole("link", { name: "返回工作台" })).toHaveAttribute("href", "/merchant");
});

test("门店表单在浏览器后退和前进后可以恢复，其他门店不可见，保存后清除", async ({ page }) => {
  const shop = await registerStore(page, "历史恢复");
  const other = await registerStore(page, "另一门店");
  await page.goto("/merchant/stores");
  const field = page.getByLabel("门店名称", { exact: true });
  const open = (name: string) => page.getByRole("link", { name: "管理" + name }).click();
  await open(shop.merchant.name);
  await field.fill("准备保存的新店名");
  await page.goBack();
  await expect(page).toHaveURL("/merchant/stores");
  await page.goForward();
  await page.getByRole("button", { name: "恢复修改" }).click();
  await expect(field).toHaveValue("准备保存的新店名");
  await page.goBack();
  await open(other.merchant.name);
  await expect(field).toHaveValue(other.merchant.name);
  await page.goBack();
  await open(shop.merchant.name);
  await page.getByRole("button", { name: "恢复修改" }).click();
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(page.getByText("门店配置已保存。", { exact: true })).toBeVisible();
  await page.reload();
  await expect(field).toHaveValue("准备保存的新店名");
  await expect(page.getByRole("button", { name: "恢复修改" })).toHaveCount(0);
});

test("门店旧草稿可核对但不会覆盖其他窗口已保存的版本", async ({ page }) => {
  const shop = await registerStore(page, "并发编辑");
  await page.goto("/merchant/stores");
  await page.getByRole("link", { name: "管理" + shop.merchant.name }).click();
  const field = page.getByLabel("门店名称", { exact: true });
  await field.fill("本窗口暂存名称");
  await page.goBack();
  await expect(page).toHaveURL("/merchant/stores");
  await saveStore(page, { ...shop, merchant: { ...shop.merchant, name: "其他窗口的新名称" } });
  await page.goForward();
  await expect(page.getByText("门店配置已有更新")).toBeVisible();
  await expect(page.getByRole("button", { name: "恢复修改" })).toHaveCount(0);
  await page.getByText("门店名称", { exact: true }).click();
  await expect(page.getByText(/旧草稿.*本窗口暂存名称/)).toBeVisible();
  await expect(page.getByText(/最新版本.*其他窗口的新名称/)).toBeVisible();
  await page.getByRole("button", { name: "舍弃旧草稿，使用最新版本" }).click();
  await expect(field).toHaveValue("其他窗口的新名称");
  await expect(page.getByRole("button", { name: "保存修改", exact: true })).toHaveCount(0);
});

test("首页地图：七个视口响应式分栏，地图进出保持原位，相册与项目照片独立", /** 核对实际画幅与布局。 */ async ({ page }) => {
  const shop = await registerStore(page, "湘江春精致湘菜");
  const items: ShopConfig["items"] = Array.from({ length: 4 }, /** 为每一列准备独立项目。 */ (_, index) => ({
    id: randomUUID(), merchantId: shop.merchant.id, type: "product", name: "招牌菜" + (index + 1), description: "",
  }));
  const photos: ShopConfig["photos"] = [];
  const gallerySize = 7;
  for (let i = 0; i < gallerySize + items.length; i++) {
    const uploaded = await page.request.post("/api/merchant/shops/" + shop.merchant.id + "/photos", {
      multipart: { file: { name: "album-" + i + ".png", mimeType: "image/png", buffer: mapTilePng } },
    });
    expect(uploaded.status()).toBe(201);
    const item = items[i - gallerySize];
    photos.push({ ...(await uploaded.json()).photo, visible: true, cover: i === 0, itemId: item?.id ?? null,
      category: item ? "item" : i ? "interior" : "exterior" });
  }
  const address = "萧山区蜀山街道御湖城农业局右（邮政银行边上）";
  const mapPin = { source: "manual", crs: "wgs84", label: "门店位置", lat: 30.142, lng: 120.265 } as const;
  await saveStore(page, { ...shop, enabledApps: ["a1", "a2", "a3"], items, photos,
    merchant: { ...shop.merchant, name: "湘江春精致湘菜", address, mapPin } });
  await serveMapTiles(page);
  await page.goto("/s/" + shop.merchant.id);
  const hero = page.locator("[data-store-media]").locator("..");
  const addressButton = hero.getByRole("button", { name: address });
  const actions = page.locator('[aria-label="到店服务"] a');
  const album = page.getByRole("region", { name: "门店相册" });
  const thumbnails = album.getByRole("button", { name: /浏览第/ });
  const next = album.getByRole("button", { name: "下一组照片" });
  const previous = album.getByRole("button", { name: "上一组照片" });
  const catalog = page.getByRole("region", { name: "本店项目" });
  /** 记录服务入口的完整外框，以便原位切换前后比较。 */
  const positions = () => actions.evaluateAll(/** 为各个服务读取独立位置。 */ links =>
    links.map(/** 获取实际外框。 */ el => el.getBoundingClientRect().toJSON()));
  await expect(actions).toHaveCount(3);
  await expect(page.getByText("湘江春精致湘菜", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("navigation", { name: "本店栏目" })).toHaveCount(0);
  await expect(thumbnails).toHaveCount(gallerySize);
  await expect(thumbnails.first()).toHaveAccessibleName(/浏览第 2 张/);
  await expect(thumbnails.last()).toHaveAccessibleName(/浏览第 1 张/);
  for (const [width, height] of [[1440, 900], [1280, 720], [1024, 768], [768, 1024], [390, 844], [360, 800], [320, 640]]) {
    await page.setViewportSize({ width, height });
    await addressButton.click({ trial: true });
    const media = (await hero.locator("[data-store-media]").boundingBox())!;
    const wide = width >= 1024;
    const addressBox = (await addressButton.boundingBox())!;
    if (wide) expect(addressBox.x).toBeGreaterThan(media.x + media.width);
    else expect(addressBox.y).toBeGreaterThan(media.y + media.height);
    expect(media.width / media.height).toBeCloseTo(16 / 9, 1);
    const frames = await catalog.locator("[data-cover-frame]").evaluateAll(/** 从实际渲染结果测量项目主图。 */ nodes =>
      nodes.map(/** 保留画幅和所在行。 */ node => node.getBoundingClientRect().toJSON()));
    expect(frames).toHaveLength(4);
    expect(frames[0].width / frames[0].height).toBeCloseTo(3 / 2, 1);
    expect(frames.filter(/** 统计首行项目列数。 */ frame => frame.y === frames[0].y)).toHaveLength(wide ? 4 : 2);
    const albumButton = hero.getByRole("button", { name: "相册 " + gallerySize });
    const albumBox = (await albumButton.boundingBox())!;
    expect(media.x + media.width - albumBox.x - albumBox.width).toBeLessThan(24);
    expect(media.y + media.height - albumBox.y - albumBox.height).toBeLessThan(24);
    await expect(next).toHaveCount(wide ? 1 : 0);
    const visible = await thumbnails.evaluateAll(/** 计算实际可见张数，包含部分露出的图。 */ nodes => {
      const row = nodes[0].parentElement!.getBoundingClientRect();
      return nodes.reduce(/** 只统计横向滚动区内的可见宽度。 */ (sum, node) => {
        const box = node.getBoundingClientRect();
        return sum + Math.max(0, Math.min(box.right, row.right) - Math.max(box.left, row.left)) / box.width;
      }, 0);
    });
    if (wide) {
      expect(visible).toBeGreaterThanOrEqual(3.99);
      expect(visible).toBeLessThanOrEqual(6.01);
    } else expect(visible).toBeCloseTo(2.3, 1);
    await expect(hero.locator("[data-cover-frame] img")).toHaveCSS("object-fit", "contain");
    if (width === 1440) {
      await albumButton.click();
      const gallery = page.getByRole("dialog", { name: "门店相册" });
      const thumbs = gallery.locator('button[aria-haspopup="dialog"]');
      await expect(thumbs).toHaveCount(gallerySize);
      expect((await thumbs.nth(1).boundingBox())!.y).toEqual((await thumbs.first().boundingBox())!.y);
      expect((await thumbs.nth(2).boundingBox())!.y).toBeGreaterThan((await thumbs.first().boundingBox())!.y);
      await gallery.getByRole("button", { name: "店内环境", exact: true }).click();
      await expect(thumbs).toHaveCount(gallerySize - 1);
      await thumbs.first().click();
      const large = page.getByRole("dialog", { name: "商家照片" });
      await large.getByRole("button", { name: "放大图片" }).click();
      await expect(large.getByRole("button", { name: "还原图片" })).toContainText("150%");
      await page.goBack();
      await expect(large).toHaveCount(0);
      await expect(thumbs).toHaveCount(gallerySize - 1);
      await gallery.getByRole("button", { name: "关闭相册" }).click();
      await expect(gallery).toHaveCount(0);
    }
    const before = await positions();
    expect(before.every(rect => rect.top >= 0 && rect.bottom <= height)).toBe(true);
    await addressButton.click();
    await expectMapAt(hero, mapPin.lat, mapPin.lng);
    await page.getByRole("button", { name: "关闭地图" }).click();
    await expect(hero).toHaveAttribute("data-media-mode", "album");
    expect(await positions()).toEqual(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await hero.getByRole("button", { name: "地图", exact: true }).click();
    await expect(hero).toHaveAttribute("data-media-mode", "compact");
    expect(await positions()).toEqual(before);
    await hero.getByRole("button", { name: "封面", exact: true }).click();
    await expect(hero).toHaveAttribute("data-media-mode", "album");
  }
  const thumbnail = thumbnails.first();
  await thumbnail.click();
  const viewer = page.getByRole("dialog", { name: "商家照片" });
  await expect(viewer).toContainText("2 / " + gallerySize);
  await page.keyboard.press("ArrowRight");
  await expect(viewer).toContainText("3 / " + gallerySize);
  await page.keyboard.press("Escape");
  await expect(thumbnail).toBeFocused();
  await thumbnail.press("End");
  await expect(thumbnails.last()).toBeFocused();
  await expect(thumbnails.last()).toBeInViewport({ ratio: .95 });
  await thumbnails.last().press("Home");
  await expect(thumbnail).toBeInViewport({ ratio: .95 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(thumbnails.last()).toBeInViewport({ ratio: .95 });
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(thumbnail).toBeInViewport({ ratio: .95 });
  await album.getByRole("button", { name: "查看完整相册" }).click();
  await expect(page.getByRole("dialog", { name: "门店相册" })).toBeVisible();
});

test("短栏目共用页底时，点击、后退和直达链接都高亮目标栏目", async ({ page }) => {
  const shop = await registerStore(page, "栏目定位");
  const uploaded = await page.request.post("/api/merchant/shops/" + shop.merchant.id + "/photos", {
    multipart: { file: { name: "cover.png", mimeType: "image/png", buffer: mapTilePng } },
  });
  const { photo } = await uploaded.json();
  await saveStore(page, { ...shop, merchant: { ...shop.merchant, description: "门店简介".repeat(18) },
    items: [{ id: randomUUID(), merchantId: shop.merchant.id, name: "家常菜", type: "dish", description: "" }],
    photos: [{ ...photo, visible: true, cover: true }] });
  await page.setViewportSize({ width: 390, height: 844 });
  const path = "/s/" + shop.merchant.id;
  await page.goto(path);
  const nav = page.getByRole("navigation", { name: "本店栏目" });
  const current = nav.locator('[aria-current="location"]');
  await nav.getByText("本店项目").click();
  await expect(current).toHaveText("本店项目");
  await nav.getByText("门店信息").click();
  await expect(current).toHaveText("门店信息");
  await page.goBack();
  await expect(page).toHaveURL(path + "#store-catalog");
  await expect(current).toHaveText("本店项目");
  await page.reload();
  await expect(current).toHaveText("本店项目");
});

test("评价回复角标只计待审核草稿，详情采用后反馈入口与历史同步",
  /** 使用真实门店和内部反馈，手工保存草稿使审核过程独立于模型响应。 */
  async ({ page }): Promise<void> => {
    const shop = await registerStore(page, "回复审核");
    const shopId = shop.merchant.id;
    const preferences = await page.request.put("/api/b2/preferences", {
      data: { shopId, version: 0, autoDraft: false, voice: "", examples: [] },
    });
    expect(preferences.status()).toBe(200);
    const selected = "等了很久才拿到餐具。";
    const verify = "请核对是否重复收费。";
    const untouched = "希望可以提供更多儿童座椅。";
    for (const text of [selected, verify, "门口排队没有引导。", untouched]) {
      const feedbackId = randomUUID();
      const submission = await page.request.post("/api/shop-visits/" + shop.cards[0].cardId, {
        data: { visitId: feedbackId, feedback: { score: 2, text, itemId: null, tagIds: [] } },
      });
      expect(submission.status()).toBe(200);
      if (text === untouched) continue;
      const created = await page.request.post("/api/b2/tasks", { data: { shopId, mode: "feedback", feedbackId } });
      expect(created.status()).toBe(201);
      const { task } = await created.json();
      const saved = await page.request.patch("/api/b2/tasks/" + task.id, {
        data: { action: "save_draft", revision: task.revision, draft: "很抱歉影响了您的用餐体验。" },
      });
      expect(saved.status()).toBe(200);
    }
    const feedbackPath = "/merchant/reviews?shop=" + shopId;
    await page.goto(feedbackPath);
    const nav = page.getByRole("navigation", { name: "工作台导航" });
    const record = page.getByRole("article").filter({ hasText: selected });
    await expect(nav.getByRole("status", { name: "3 条回复待审核" })).toBeVisible();
    await expect(record.getByRole("link", { name: "确认回复" })).toBeVisible();
    await expect(page.getByRole("article").filter({ hasText: untouched }).getByRole("link", { name: "起草回复" })).toBeVisible();
    await nav.getByRole("link", { name: "评价回复", exact: true }).click();
    await expect(page.getByRole("button", { name: "待处理", exact: true })).toContainText("4");
    const sensitive = page.getByRole("article").filter({ hasText: verify });
    await expect(sensitive).toContainText("需核实");
    await expect(sensitive.getByRole("button")).toBeEnabled();
    await expect(sensitive.getByRole("checkbox")).toHaveCount(0);
    await record.getByRole("button").click();
    await expect(page.getByRole("region", { name: "顾客反馈原文" })).toContainText(selected);
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("button", { name: "只采用", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(nav.getByRole("status", { name: "2 条回复待审核" })).toBeVisible();
    await expect(page.getByRole("button", { name: "待处理", exact: true })).toContainText("3");
    await expect(record).toHaveCount(0);
    await page.getByRole("button", { name: "历史记录" }).click();
    await expect(record).toContainText("已采用");
    await page.goto(feedbackPath);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "打开工作台导航" }).click();
    await expect(nav.getByRole("status", { name: "2 条回复待审核" })).toBeVisible();
    await page.keyboard.press("Escape");
    await record.getByRole("link", { name: "查看回复" }).click();
    await expect(page.getByRole("region", { name: "回复记录" })).toContainText(selected);
  });

test("碰卡 AI 店长的商家预览、发布、独立顾客入口和停用",
  /** 使用自定义业态验证真实门店授权和点位。直接选项目无需调用外部模型。 */
  async ({ page, browser, baseURL }): Promise<void> => {
    test.setTimeout(75_000);
    const created = await page.request.post("/api/merchant/shops", { data: { name: "向日工坊", category: "other" } });
    expect(created.status()).toBe(201);
    const { shop: draft }: { shop: ShopConfig } = await created.json();
    const id = draft.merchant.id;
    test.info().annotations.push({ type: "createdShop", description: id });
    const shop = await saveStore(page, {
      ...draft, status: "active", enabledApps: ["a1", "a2", "a3"],
      merchant: { ...draft.merchant, description: "手工版画与作品展览", address: "向日路 8 号", businessHours: "每日 10:00–18:00" },
      items: [{
        id: "workshop", merchantId: id, name: "版画体验", type: "custom", typeLabel: "课程", description: "内部打标信息",
        publicDescription: "体验包含材料", price: { kind: "fixed", fen: 3950, unit: "人" },
      }],
    });
    let visits = 0;
    page.on("request", /** 预览期间禁止产生真实访问。 */ request => {
      if (request.method() === "POST" && request.url().includes("/api/shop-visits/")) visits++;
    });
    await page.goto("/agents/tap-manager?shop=" + id);
    const config = page.getByRole("group", { name: "接待配置" });
    const hero = page.getByRole("complementary", { name: "小禾接待" });
    /** 两栏都从同一行开始并在同一行结束，切换栏目和增加问答时仍然对齐。 */
    async function checkCards(): Promise<void> {
      const [left, right] = await Promise.all([config.boundingBox(), hero.boundingBox()]);
      if (!left || !right) throw new Error("接待配置与预览卡片应同时可见");
      expect(left.x + left.width).toBeLessThan(right.x);
      expect(left.y).toBe(right.y);
      expect(left.height).toBe(right.height);
    }
    const intro = config.getByLabel("经营内容");
    await expect(intro).toHaveValue(shop.merchant.description);
    await expect(config.getByRole("checkbox")).toHaveCount(0);
    await expect(config.getByRole("button", { name: "项目与价格" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "发布并开通" })).toBeEnabled();
    await checkCards();
    await intro.fill("本周开放版画体验");
    await config.getByRole("button", { name: "恢复沿用" }).click();
    await expect(intro).toHaveValue(shop.merchant.description);
    await intro.fill("临时介绍");
    await intro.clear();
    await intro.blur();
    await expect(intro).toHaveValue(shop.merchant.description);
    await expect(page.getByRole("button", { name: "保存草稿" })).toBeDisabled();
    await config.getByRole("button", { name: "添加问答" }).click();
    const dialog = page.getByRole("dialog", { name: "添加问答" });
    await dialog.getByLabel("顾客的问题").fill("可以停车吗？");
    await dialog.getByLabel("小禾的回答").fill("正门左侧有停车场。");
    await dialog.getByRole("button", { name: "完成" }).click();
    await expect(config.getByRole("button", { name: "可以停车吗？" })).toBeVisible();
    await checkCards();
    await hero.getByLabel("预览点位").selectOption("");
    await page.getByRole("button", { name: "点位指引" }).click();
    await expect(config.getByText(/线上门店没有实体位置/)).toBeVisible();
    await checkCards();
    await page.getByLabel("选择点位").selectOption(shop.cards[0].pointId);
    await page.getByLabel(/专属说明/).fill("按指示牌左转");
    await checkCards();
    await page.getByRole("button", { name: "接待资料" }).click();
    await expect(hero.getByLabel("预览点位")).toHaveValue(shop.cards[0].pointId);
    await page.getByRole("button", { name: "预览接待" }).click();
    const preview = page.getByRole("dialog", { name: "预览小禾接待" });
    await preview.getByRole("button", { name: "打字聊" }).click();
    await preview.getByRole("button", { name: "门店资料" }).click();
    await expect(preview).toContainText("按指示牌左转");
    await expect(preview).toContainText(shop.merchant.description);
    await expect(preview).toContainText(shop.merchant.address);
    await expect(preview).toContainText(shop.merchant.businessHours);
    await expect(preview).toContainText("可以停车吗？");
    await expect(preview).toContainText("体验包含材料");
    await expect(preview).toContainText("39.5 元 / 人");
    await expect(preview).not.toContainText("内部打标信息");
    await preview.getByRole("button", { name: "关闭面板" }).click();
    await preview.getByRole("button", { name: "关闭预览" }).click();
    expect(visits).toBe(0);
    await page.getByRole("button", { name: "发布并开通" }).click();
    await expect(page.getByText("接待中", { exact: true })).toBeVisible();
    await checkCards();
    await page.setViewportSize({ width: 390, height: 844 });
    const [mobileForm, mobileCard, greeting, picker] = await Promise.all([
      config.boundingBox(), hero.boundingBox(),
      hero.getByRole("heading", { name: "你好呀，我是小禾" }).boundingBox(), hero.getByLabel("预览点位").boundingBox(),
    ]);
    if (!mobileForm || !mobileCard || !greeting || !picker) throw new Error("移动端应保留形象、预览点位和接待配置");
    expect(mobileCard.y + mobileCard.height).toBeLessThan(mobileForm.y);
    expect(greeting.x + greeting.width).toBeLessThan(picker.x);
    expect(mobileCard.x + mobileCard.width).toBeLessThanOrEqual(390);
    const guest = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
    try {
      const customer = await guest.newPage();
      await customer.goto("/t/" + shop.cards[0].cardId);
      // 小禾是第四项服务时才换成两列，图标中的 SVG 节点不计入服务数。
      const services = customer.getByRole("region", { name: "到店服务" }).getByRole("link");
      await expect(services).toHaveCount(4);
      const rows = () => services.evaluateAll(links => links.map(link => link.getBoundingClientRect().top));
      const [first, second, third, fourth] = await rows();
      expect(first).toBe(second);
      expect(third).toBeGreaterThan(first);
      expect(fourth).toBe(third);
      await customer.getByRole("link", { name: "和小禾聊聊" }).click();
      await expect(customer.getByRole("navigation", { name: "工作台导航" })).toHaveCount(0);
      await customer.getByRole("button", { name: "打字聊" }).click();
      await customer.getByRole("button", { name: "门店资料" }).click();
      const sheet = customer.getByRole("dialog", { name: "门店资料" });
      await expect(sheet).toContainText("按指示牌左转");
      await sheet.getByRole("button", { name: "添加版画体验" }).click();
      await sheet.getByRole("button", { name: "已选 1 项" }).click();
      const choices = customer.getByRole("dialog", { name: "我的选择" });
      await expect(choices).toContainText("预计 39.5 元");
      // 连续点击时，面板动效和控件聚焦不能把整个顾客通话画面滚出屏幕。
      await expect.poll(async () => (await choices.boundingBox())?.x).toBe(0);
      await customer.goto("/s/" + id + "/manager");
      await customer.getByRole("button", { name: "打字聊" }).click();
      await customer.getByRole("button", { name: "门店资料" }).click();
      await expect(sheet).toContainText("手工版画与作品展览");
      await expect(sheet).not.toContainText("按指示牌左转");
      await page.getByRole("button", { name: "停用接待" }).click();
      await page.getByRole("button", { name: "确认停用" }).click();
      await expect(page.getByText("已停用接待，草稿保留。")).toBeVisible();
      await customer.reload();
      await expect(customer.getByRole("heading", { name: "这项服务暂未开放" })).toBeVisible();
      await customer.goto("/t/" + shop.cards[0].cardId);
      await expect(services).toHaveCount(3);
      expect(new Set(await rows()).size).toBe(1);
    } finally {
      await guest.close();
    }
  });
