/** 独立门店顾客入口的端到端验收。所有门店和素材均由隔离测试服务创建。 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "./fixtures";
import type { ShopConfig, ShopPhoto } from "../src/domain/shops";
import { configureRestaurant } from "../test/fixtures/restaurant";
import { mockNextDraft } from "./mock-a1-draft";
import { reviewReady } from "../test/fixtures/review";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJklEQVR4nGM0nxjGQEvARFPTRy0YtWDUglELRi0YtWDUglELqAYACnIBTi10gaUAAAAASUVORK5CYII=", "base64");
const management = (id: string) => "/api/merchant/shops/" + id;
const home = (id: string) => "/s/" + id;

async function readStore(request: APIRequestContext, id: string): Promise<ShopConfig> {
  const response = await request.get(management(id));
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).shop;
}

async function saveStore(request: APIRequestContext, shop: ShopConfig): Promise<ShopConfig> {
  const response = await request.put(management(shop.merchant.id), { data: reviewReady(shop) });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).shop;
}

async function newStore(request: APIRequestContext, apps: ShopConfig["enabledApps"] = ["a1", "a2", "a3"]): Promise<ShopConfig> {
  const response = await request.post("/api/merchant/shops", {
    data: { name: "顾客主页验收-" + randomUUID().slice(0, 8), category: "restaurant" },
  });
  expect(response.status(), await response.text()).toBe(201);
  const draft: ShopConfig = (await response.json()).shop;
  return saveStore(request, { ...configureRestaurant(draft), enabledApps: apps,
    merchant: { ...draft.merchant, address: "测试街 18 号", businessHours: "10:00–21:00",
      description: "每天现做的小馆，欢迎来店里坐坐。" },
  });
}

async function uploadPhoto(request: APIRequestContext, id: string, name: string): Promise<ShopPhoto> {
  const response = await request.post(management(id) + "/photos", {
    multipart: { file: { name, mimeType: "image/png", buffer: png } },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()).photo;
}

function watchVisits(page: Page) {
  const requests: { card: string; visitId: string }[] = [];
  page.on("request", request => {
    const match = new URL(request.url()).pathname.match(/^\/api\/shop-visits\/([^/]+)$/);
    if (match && request.method() === "POST") {
      requests.push({ card: match[1], visitId: request.postDataJSON().visitId });
    }
  });
  return requests;
}

async function returnHome(page: Page, path: string) {
  const back = page.getByRole("link", { name: "返回本店", exact: true }).first();
  await expect(back).toHaveAttribute("href", path);
  await back.click();
  await expect(page).toHaveURL(url => url.pathname === path);
}

async function noOverflow(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

async function expectUnavailable(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response).not.toBeNull();
  if (response!.status() < 400) {
    await expect(page.locator("body")).toContainText(/暂未开放|暂不可用|暂停|尚未开放|暂时无法访问/);
  }
  await expect(page.getByRole("button", { name: "4 星", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "确认加入", exact: true })).toHaveCount(0);
}

test("独立链接在新浏览器直达，同一次访问穿过三项服务与剪辑台后返回本店，旧 NFC 入口仍可用", async ({ browser, request, baseURL, page: manager }) => {
  test.setTimeout(150_000);
  const shop = await newStore(request);
  const customer = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const page = await customer.newPage();
  const visits = watchVisits(page);
  const path = home(shop.merchant.id);
  try {
    const recorded = page.waitForResponse(r => r.url().includes("/api/shop-visits/") && r.ok());
    expect((await page.goto(path))!.status()).toBe(200);
    await recorded;
    await expect(page.getByRole("heading", { name: shop.merchant.name, exact: true })).toBeVisible();
    await expect(page).toHaveTitle(new RegExp(shop.merchant.name));
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", new URL(path, baseURL).href);
    await expect(page.getByRole("navigation", { name: "工作台导航" })).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("当前点位");
    await expect(page.locator("body")).not.toContainText("AI 超市");
    for (const width of [320, 390, 1440]) {
      await noOverflow(page, width);
      await expect(page.getByRole("link", { name: "写到店评价", exact: true })).toBeInViewport();
      if (width !== 320) await page.screenshot({ path: test.info().outputPath("storefront-" + width + ".png"), fullPage: true });
    }
    for (const [label, suffix] of [["写到店评价", "/experience"], ["AI 帮我出片", "/video"], ["加入本店会员", "/member"]] as const) {
      await page.getByRole("link", { name: label, exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === path + suffix);
      await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
      await expect(page).toHaveTitle(new RegExp(shop.merchant.name));
      await expect(page.getByRole("navigation", { name: "工作台导航" })).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
      if (suffix === "/video") {
        await page.getByRole("link", { name: "打开剪辑台", exact: true }).click();
        await expect(page).toHaveURL(url => url.pathname === path + "/studio");
        await expect(page.getByRole("heading", { name: "我的剪辑台", exact: true })).toBeVisible();
      }
      await returnHome(page, path);
    }
    expect(new Set(visits.map(visit => visit.visitId)).size).toBe(1);
    expect(new Set(visits.map(visit => visit.card)).size).toBe(1);
    expect(visits[0].card).not.toBe(shop.cards[0].cardId);
    const fresh = await readStore(request, shop.merchant.id);
    const renamed = fresh.merchant.name + "新店名";
    await saveStore(request, { ...fresh, merchant: { ...fresh.merchant, name: renamed } });
    await page.reload();
    await expect(page.getByRole("heading", { name: renamed, exact: true })).toBeVisible();
    expect(new Set(visits.map(visit => visit.visitId)).size).toBe(1);
    expect(new Set(visits.map(visit => visit.card)).size).toBe(1);

    const physical = "/t/" + shop.cards[0].cardId;
    const physicalRecorded = page.waitForResponse(r => new URL(r.url()).pathname === "/api/shop-visits/" + shop.cards[0].cardId && r.ok());
    await page.goto(physical);
    await physicalRecorded;
    await expect(page.locator("body")).toContainText("临窗桌台");
    await page.getByRole("link", { name: "写到店评价", exact: true }).click();
    await returnHome(page, physical);
    expect(new Set(visits.map(visit => visit.card)).size).toBe(2);

    await manager.goto("/merchant/touchpoints?shop=" + shop.merchant.id);
    const online = manager.getByRole("row").filter({ has: manager.getByRole("rowheader", { name: "线上门店", exact: true }) });
    await expect(online).not.toContainText("已移除");
    await expect(online.locator('[data-label="点位访问次数"]')).toHaveText("1");
    const point = manager.getByRole("row").filter({ has: manager.getByRole("rowheader", { name: "临窗桌台", exact: true }) });
    await expect(point.locator('[data-label="点位访问次数"]')).toHaveText("1");
  } finally { await customer.close(); }
});

test("公开封面和项目独立于评价开关，私有照片不公开，关停服务直达不可操作", async ({ page, request }) => {
  test.setTimeout(100_000);
  let shop = await newStore(request, ["a2", "a3"]);
  const cover = await uploadPhoto(request, shop.merchant.id, "public-cover.png");
  const privatePhoto = await uploadPhoto(request, shop.merchant.id, "private-room.png");
  shop = await saveStore(request, { ...shop, photos: [
    { ...cover, visible: true, cover: true, caption: "公开门店封面" },
    { ...privatePhoto, visible: false, caption: "内部资料仅管理端可见" },
  ] });
  const path = home(shop.merchant.id);
  await page.goto(path);
  await expect(page.getByRole("button", { name: "查看完整封面", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /相册/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "本店项目", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "写到店评价", exact: true })).toHaveCount(0);
  const publicUrl = "/api/shop-photos/" + shop.merchant.id + "/" + cover.id;
  const privateUrl = "/api/shop-photos/" + shop.merchant.id + "/" + privatePhoto.id;
  expect((await request.get(publicUrl)).status()).toBe(200);
  expect((await request.get(privateUrl)).status()).toBe(404);
  expect(await (await request.get(path)).text()).not.toContain(privatePhoto.id);
  await expectUnavailable(page, path + "/experience");

  shop = await saveStore(request, { ...(await readStore(request, shop.merchant.id)), enabledApps: [] });
  expect((await page.goto(path))!.status()).toBe(200);
  await expect(page.getByRole("button", { name: "查看完整封面", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /相册/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /写到店评价|AI 帮我出片|加入本店会员/ })).toHaveCount(0);
  expect((await request.get(publicUrl)).status()).toBe(200);
  await expectUnavailable(page, path + "/video");
  await expectUnavailable(page, path + "/member");
});

test("线上入口可以真实保存评价，生成调用使用隔离响应，完成后仍回到当前门店", async ({ page, request }) => {
  const shop = await newStore(request, ["a1"]);
  const path = home(shop.merchant.id);
  const visits = watchVisits(page);
  await page.goto(path + "/experience");
  await page.getByRole("button", { name: "4 星", exact: true }).click();
  await page.getByRole("button", { name: "服务友好", exact: true }).click();
  const text = "这次来店里，工作人员说话很亲切，点单时也耐心介绍。";
  await mockNextDraft(page, text);
  await page.getByRole("button", { name: "AI 帮我写评价", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "可编辑评价草稿", exact: true })).toHaveValue(text);
  await expect(page.getByRole("button", { name: "复制评价", exact: true })).toBeEnabled();
  await expect(page.getByRole("region", { name: "平台评价" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "去绑定", exact: true })).toHaveCount(0);
  const saved = page.waitForResponse(r => r.url().includes("/api/shop-visits/") && r.request().postDataJSON()?.feedback && r.ok());
  await page.getByRole("button", { name: "仅发送给商家", exact: true }).click();
  await saved;
  await expect(page.getByRole("heading", { name: "反馈已送达", exact: true })).toBeVisible();
  await returnHome(page, path);
  expect(new Set(visits.map(visit => visit.visitId)).size).toBe(1);
  await page.goto("/merchant/reviews?shop=" + shop.merchant.id);
  await expect(page.locator("body")).toContainText(text);
  await expect(page.locator("body")).toContainText("线上门店");
});

test("匿名会员与个人素材按浏览器隔离，两家门店互不串页", async ({ browser, request, baseURL }) => {
  test.setTimeout(120_000);
  const shop = await newStore(request, ["a2", "a3"]);
  const secondShop = await newStore(request, ["a3"]);
  const first = await browser.newContext({ baseURL });
  const second = await browser.newContext({ baseURL });
  const guest = await first.newPage();
  const stranger = await second.newPage();
  const path = home(shop.merchant.id);
  try {
    await guest.goto(path + "/member");
    await guest.getByRole("button", { name: "今天第一次来", exact: true }).click();
    const choices = guest.locator('[role="group"]').filter({ has: guest.locator("button[aria-pressed]") });
    await choices.getByRole("button").first().click();
    await guest.getByRole("button", { name: "确认加入", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "已加入这家店", exact: true })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole("button", { name: "修改偏好", exact: true })).toBeVisible();
    await expect(guest.locator("body")).not.toContainText("线上门店");
    await returnHome(guest, path);

    await stranger.goto(path + "/member");
    await expect(stranger.getByRole("heading", { name: "已加入这家店", exact: true })).toHaveCount(0);
    await expect(stranger.getByRole("button", { name: "今天第一次来", exact: true })).toBeVisible();
    await guest.goto(home(secondShop.merchant.id) + "/member");
    await expect(guest.locator("body")).toContainText(secondShop.merchant.name);
    await expect(guest.locator("body")).not.toContainText(shop.merchant.name);
    await expect(guest.getByRole("button", { name: "今天第一次来", exact: true })).toBeVisible();

    const firstLibrary = guest.waitForResponse(r => new URL(r.url()).pathname === "/api/a2/library" && r.ok());
    await guest.goto(path + "/video");
    await firstLibrary;
    const otherLibrary = stranger.waitForResponse(r => new URL(r.url()).pathname === "/api/a2/library" && r.ok());
    await stranger.goto(path + "/video");
    await otherLibrary;
    const upload = await first.request.post("/api/a2/assets", { multipart: { file: { name: "我的照片.png", mimeType: "image/png", buffer: png } } });
    expect(upload.status(), await upload.text()).toBe(201);
    const { asset } = await upload.json();
    expect((await first.request.get(asset.url)).status()).toBe(200);
    expect((await second.request.get(asset.url)).status()).toBe(404);
  } finally { await first.close(); await second.close(); }
});

test("管理预览不记录访问，未保存修改不公开，点位分享与二维码使用统一可达地址", async ({ page, request, baseURL }) => {
  test.setTimeout(90_000);
  const shop = await newStore(request);
  const path = home(shop.merchant.id);
  const visits = watchVisits(page);
  await page.goto("/merchant/stores/" + shop.merchant.id);
  await expect(page.getByRole("heading", { name: shop.merchant.name, exact: true })).toBeVisible();
  const card = shop.cards[0].cardId;
  const point = page.getByRole("dialog", { name: "分享 · 临窗桌台", exact: true });
  await page.getByRole("button", { name: "分享点位 · 临窗桌台" }).click();
  const open = point.getByRole("link", { name: "以顾客身份打开门店首页 · 新窗口", exact: true });
  await expect(open).toHaveAttribute("href", new RegExp("/t/" + card + "$"));
  await page.keyboard.press("Escape");
  const savedName = shop.merchant.name;
  const draftName = "尚未保存-" + randomUUID().slice(0, 8);
  await page.getByLabel("门店名称", { exact: true }).fill(draftName);
  await page.getByRole("button", { name: "预览门店首页", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "门店首页预览", exact: true });
  await expect(preview.getByRole("heading", { name: draftName, exact: true })).toBeVisible();
  await expect(preview.getByRole("button", { name: "写到店评价", exact: true })).toBeDisabled();
  await expect(preview).toContainText("未保存");
  expect(visits).toHaveLength(0);
  const publicResponse = await request.get(path);
  expect(publicResponse.status()).toBe(200);
  const html = await publicResponse.text();
  expect(html).toContain(savedName);
  expect(html).not.toContain(draftName);
  await preview.getByRole("button", { name: "关闭预览", exact: true }).click();
  await page.getByRole("button", { name: "取消修改", exact: true }).click();
  await page.getByRole("button", { name: "分享点位 · 临窗桌台" }).click();
  const qr = page.locator('img[src*="/api/stores/entry/' + card + '/qr"]');
  await expect(qr).toBeVisible();
  await expect.poll(() => qr.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const share = await request.get("/api/stores/" + shop.merchant.id + "/share");
  expect(share.status()).toBe(200);
  const value = await share.json();
  expect(value.url).toBe(new URL(path, baseURL).href);
  expect(value.homeUrl).toBe(value.url);
  expect((await request.get(value.url)).status()).toBe(200);
  const svg = await request.get(value.qrUrl);
  expect(svg.status()).toBe(200);
  expect(svg.headers()["content-type"]).toContain("image/svg+xml");
  expect(await svg.text()).toContain("<svg");
  expect(visits).toHaveLength(0);
});

test("草稿和暂停门店不能通过主页、服务直达或公开照片读取未公开内容", async ({ page, request }) => {
  const created = await request.post("/api/merchant/shops", { data: { name: "未公开-" + randomUUID().slice(0, 8), category: "restaurant" } });
  const draft: ShopConfig = (await created.json()).shop;
  const secret = "未发布内容-" + randomUUID();
  const photo = await uploadPhoto(request, draft.merchant.id, "draft-cover.png");
  let shop = await saveStore(request, { ...draft, merchant: { ...draft.merchant, description: secret },
    photos: [{ ...photo, visible: true, cover: true }] });
  const photoUrl = "/api/shop-photos/" + shop.merchant.id + "/" + photo.id;
  for (const status of ["draft", "paused"] as const) {
    if (status === "paused") shop = await saveStore(request, { ...shop, status });
    for (const suffix of ["", "/experience", "/video", "/member"]) {
      const response = await page.goto(home(shop.merchant.id) + suffix);
      expect(response).not.toBeNull();
      const html = await response!.text();
      expect(html).not.toContain(secret);
      expect(html).not.toContain(photo.id);
      expect(await page.title()).not.toContain(shop.merchant.name);
      await expect(page.locator("body")).not.toContainText(secret);
      await expect(page.getByRole("heading", { name: shop.merchant.name, exact: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: /写到店评价|AI 帮我出片|加入本店会员/ })).toHaveCount(0);
    }
    expect((await request.get(photoUrl)).status()).toBe(404);
    expect((await request.get("/api/stores/" + shop.merchant.id + "/share")).status()).toBe(404);
  }
});


test("同浏览器从实体卡换到门店链接可继续原作品与会员，其他浏览器和门店仍隔离", async ({ browser, request, baseURL }) => {
  test.setTimeout(120_000);
  const shop = await newStore(request, ["a2", "a3"]);
  const otherShop = await newStore(request, ["a2", "a3"]);
  const customer = await browser.newContext({ baseURL });
  const outsider = await browser.newContext({ baseURL });
  const page = await customer.newPage();
  const stranger = await outsider.newPage();
  const card = shop.cards[0].cardId;
  const physical = "/t/" + card;
  const path = home(shop.merchant.id);
  const otherPath = home(otherShop.merchant.id);
  async function enterStudio(tab: Page, entry: string) {
    const loading = tab.waitForResponse(response => new URL(response.url()).pathname === "/api/a2/projects"
      && response.request().method() === "GET" && response.ok());
    await tab.goto(entry + "/studio");
    const response = await loading;
    const currentCard = new URL(response.url()).searchParams.get("cardId");
    expect(currentCard).toBeTruthy();
    return { cardId: currentCard!, index: await response.json() };
  }
  try {
    await page.goto(physical + "/member");
    await page.getByRole("button", { name: "今天第一次来", exact: true }).click();
    await page.getByRole("button", { name: "品质", exact: true }).click();
    const joined = page.waitForResponse(response => new URL(response.url()).pathname === "/api/a3/cards/" + card
      && response.request().method() === "POST" && response.ok());
    await page.getByRole("button", { name: "确认加入", exact: true }).click();
    const originalMember = (await (await joined).json()).member;
    expect(originalMember.id).toBeTruthy();
    await expect(page.getByRole("heading", { name: "已加入这家店", exact: true })).toBeVisible();

    await enterStudio(page, physical);
    const uploaded = await customer.request.post("/api/a2/assets", {
      multipart: { file: { name: "在店里拍的照片.png", mimeType: "image/png", buffer: png } },
    });
    expect(uploaded.status(), await uploaded.text()).toBe(201);
    const { asset } = await uploaded.json();
    const created = await customer.request.post("/api/a2/library", { data: {
      name: "到店留下的作品-" + randomUUID().slice(0, 8), kind: "work", cardId: card, platform: "douyin",
      shots: [{ id: "photo", assetId: asset.id, startFrame: 0, durationFrames: 90,
        text: "", muted: true, replaceable: false, fit: "cover" }],
    } });
    expect(created.ok(), await created.text()).toBe(true);
    const { record } = await created.json();
    await page.reload();
    await expect(page.getByRole("link").filter({ hasText: record.name })).toBeVisible();

    const online = await enterStudio(page, path);
    expect(online.cardId).not.toBe(card);
    expect(online.index.projects).toEqual(expect.arrayContaining([expect.objectContaining({ id: record.id, cardId: card })]));
    const savedWork = page.getByRole("link").filter({ hasText: record.name });
    await expect(savedWork).toHaveAttribute("href", new RegExp("^" + path + "/studio/projects/" + record.id));
    await savedWork.click();
    await expect(page).toHaveURL(url => url.pathname === path + "/studio/projects/" + record.id);
    await expect(page.getByRole("region", { name: "剪辑工作区", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "更多项目操作", exact: true }).click();
    await page.getByRole("button", { name: "改名", exact: true }).click();
    const renamed = record.name + "回家后继续";
    await page.getByLabel("作品名称", { exact: true }).fill(renamed);
    const edited = page.waitForResponse(response => new URL(response.url()).pathname === "/api/a2/library/" + record.id + "/editor"
      && response.request().method() === "POST" && response.ok());
    await page.getByRole("button", { name: "保存名称", exact: true }).click();
    await edited;
    await expect(page.getByRole("heading", { name: renamed, exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: renamed, exact: true })).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === path + "/studio/projects/" + record.id);
    const restored = await customer.request.get("/api/a2/projects/" + record.id + "?cardId=" + online.cardId);
    expect(restored.status(), await restored.text()).toBe(200);
    expect((await restored.json()).record).toMatchObject({ id: record.id, name: renamed, cardId: card });
    await page.getByRole("button", { name: "返回我的剪辑", exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === path + "/studio");
    await expect(page.getByRole("link").filter({ hasText: renamed })).toBeVisible();

    // 在独立门店地址现场新建另一份作品，验证线上入口自身也可读写项目库。
    await page.getByRole("button", { name: "新建剪辑项目", exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === path + "/studio/new");
    await page.getByRole("button", { name: "在店里拍的照片.png", exact: true }).click();
    const onlineName = "线上新建的作品-" + randomUUID().slice(0, 8);
    await page.getByLabel("作品名称", { exact: true }).fill(onlineName);
    const onlineCreated = page.waitForResponse(response => new URL(response.url()).pathname === "/api/a2/library"
      && response.request().method() === "POST" && response.ok());
    await page.getByRole("button", { name: "开始剪辑", exact: true }).click();
    const onlineRecord = (await (await onlineCreated).json()).record;
    expect(onlineRecord.cardId).toBe(online.cardId);
    expect(onlineRecord.id).not.toBe(record.id);
    await expect(page).toHaveURL(url => url.pathname === path + "/studio/projects/" + onlineRecord.id);
    await expect(page.getByRole("heading", { name: onlineName, exact: true })).toBeVisible();
    await page.getByRole("button", { name: "返回我的剪辑", exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === path + "/studio");
    await expect(page.getByRole("link").filter({ hasText: onlineName })).toBeVisible();
    await expect(page.getByRole("link").filter({ hasText: renamed })).toBeVisible();

    const memberRead = page.waitForResponse(response => new URL(response.url()).pathname === "/api/a3/cards/" + online.cardId
      && response.request().method() === "GET" && response.ok());
    await page.goto(path + "/member");
    const recoveredMember = (await (await memberRead).json()).member;
    expect(recoveredMember).toMatchObject({
      id: originalMember.id, joinedAt: originalMember.joinedAt,
      revision: originalMember.revision, current: originalMember.current,
    });
    await expect(page.getByRole("heading", { name: "已加入这家店", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "确认加入", exact: true })).toHaveCount(0);
    await returnHome(page, path);

    const another = await enterStudio(page, otherPath);
    expect(another.index.projects.some((project: { id: string }) => project.id === record.id)).toBe(false);
    await expect(page.getByRole("link").filter({ hasText: renamed })).toHaveCount(0);
    expect((await customer.request.get("/api/a2/projects/" + record.id + "?cardId=" + another.cardId)).status()).toBe(404);
    await page.goto(otherPath + "/studio/projects/" + record.id);
    await expect(page.getByRole("heading", { name: "无法打开这个项目", exact: true })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(renamed);

    const separate = await enterStudio(stranger, path);
    expect(separate.index.projects.some((project: { id: string }) => project.id === record.id)).toBe(false);
    await expect(stranger.getByRole("link").filter({ hasText: renamed })).toHaveCount(0);
    expect((await outsider.request.get("/api/a2/projects/" + record.id + "?cardId=" + online.cardId)).status()).toBe(404);
    expect((await outsider.request.get(asset.url)).status()).toBe(404);
    await stranger.goto(path + "/studio/projects/" + record.id);
    await expect(stranger.getByRole("heading", { name: "无法打开这个项目", exact: true })).toBeVisible();
    await expect(stranger.locator("body")).not.toContainText(renamed);
  } finally { await customer.close(); await outsider.close(); }
});

test("门店管理的工作台体验保留线上点位和经营范围，两个返回入口与公开分享分离", async ({ page, request }) => {
  test.setTimeout(130_000);
  const shop = await newStore(request);
  const { id, name } = shop.merchant;
  const edit = "/merchant/stores/" + id;
  const base = edit + "/experience";
  const overview = "/merchant?shop=" + id;
  const visits = watchVisits(page);
  await page.goto(edit);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const point = page.getByRole("dialog", { name: "分享 · 临窗桌台", exact: true }).first();
  await page.getByRole("button", { name: "分享点位 · 临窗桌台" }).click();
  await expect(point.getByRole("link", { name: /以顾客身份打开门店首页/ })).toHaveAttribute("href", new RegExp("/t/" + shop.cards[0].cardId + "$"));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("link", { name: "在工作台体验", exact: true }).first().click();
  await expect(page).toHaveURL(base);
  await expect.poll(() => visits.length).toBeGreaterThan(0);
  expect(shop.cards.map(card => card.cardId)).not.toContain(visits[0].card);

  for (const [label, path] of [["写到店评价", "/review"], ["AI 帮我出片", "/video"], ["加入本店会员", "/member"]]) {
    for (const side of ["left", "right"]) {
      if (page.url().endsWith(overview)) await page.goto(base);
      await page.getByRole("link", { name: label, exact: true }).click();
      await expect(page).toHaveURL(base + path);
      if (side === "left") await page.reload();
      if (path === "/review" && side === "left") {
        await page.getByRole("button", { name: "2 星", exact: true }).click();
        await page.getByLabel("补充感受", { exact: true }).fill("等候有点久，希望有进度提示。");
        await page.getByRole("button", { name: "仅发送给商家", exact: true }).click();
        await expect(page.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
      }
      if (path === "/video") {
        await page.getByRole("link", { name: "打开剪辑台" }).click();
        await expect(page).toHaveURL(url => url.pathname === base + "/studio");
        await page.getByRole("button", { name: "新建剪辑项目", exact: true }).click();
        await expect(page).toHaveURL(url => url.pathname === base + "/studio/new");
        await page.getByRole("link", { name: "返回我的剪辑" }).click();
        await page.getByRole("link", { name: "返回 AI 帮我出片" }).click();
        await expect(page).toHaveURL(base + path);
      }
      if (path === "/member") {
        if (side === "left") {
          await page.getByRole("button", { name: "今天第一次来", exact: true }).click();
          await page.getByRole("button", { name: "品质", exact: true }).click();
          await page.getByRole("button", { name: "确认加入", exact: true }).click();
        }
        await expect(page.getByRole("heading", { name: "已加入这家店" })).toBeVisible();
        await expect(page.getByRole("link", { name: "返回门店列表" })).toHaveAttribute("href", "/agents/tap-member?shop=" + id);
      }
      const left = page.getByRole("region", { name: "当前点位" }).getByRole("link", { name, exact: true });
      const right = page.getByRole("link", { name: "返回工作台", exact: true });
      await expect(left).toHaveAttribute("href", overview);
      await expect(right).toHaveAttribute("href", overview);
      await (side === "left" ? left : right).click();
      await expect(page).toHaveURL(overview);
    }
  }
  expect(new Set(visits.map(v => v.card)).size).toBe(1);
  await page.goto(edit);
  const card = shop.cards[0].cardId;
  await page.getByRole("button", { name: "分享点位 · 临窗桌台" }).click();
  await expect(point.getByRole("link", { name: /以顾客身份/ })).toHaveAttribute("href", new RegExp("/t/" + card + "$"));
  await point.getByRole("link", { name: "在工作台体验" }).click();
  await expect(page).toHaveURL(base + "/point/" + card);
  await page.getByRole("link", { name: "写到店评价" }).click();
  await expect(page).toHaveURL(base + "/point/" + card + "/review");
  await expect(page.getByRole("region", { name: "当前点位" })).toContainText("临窗桌台");
  await page.getByRole("link", { name: "返回工作台" }).click();
  await expect(page).toHaveURL(overview);
  await page.goto(home(id) + "/member?from=workspace&shop=" + id);
  await expect(page.getByRole("link", { name: "返回工作台" })).toHaveCount(0);
  await returnHome(page, home(id));
});

test("商家体验拒绝串店卡号和未开放服务，广场评价与手机菜单均回工作台", async ({page, request}) => {
  const shop = await newStore(request, ["a1"]);
  const other = await newStore(request);
  const base = "/merchant/stores/" + shop.merchant.id + "/experience";
  await page.goto(base + "/point/" + other.cards[0].cardId + "/review");
  await expect(page.getByRole("button", { name: "2 星" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(other.merchant.name);
  await page.goto(base + "/video");
  await expect(page.getByText("这项服务暂未开放")).toBeVisible();
  await page.goto("/");
  await page.getByRole("article").filter({ hasText: "A1 到店评价" }).getByRole("link", { name: "打开应用" }).click();
  await expect(page).toHaveURL("/agents/experience-assistant?from=workspace");
  await page.getByRole("article").filter({ hasText: shop.merchant.name }).getByRole("link").first().click();
  await page.getByRole("link", { name: "返回工作台" }).click();
  await expect(page).toHaveURL("/merchant");
  await page.getByRole("button", { name: "打开工作台导航" }).click();
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name: "到店评价" }).click();
  await expect(page).toHaveURL("/agents/experience-assistant?from=workspace");
});

test("顾客无需点位即可选店，只有实体链接才记录对应点位",
  /** 用全新的匿名浏览器验证列表、线上入口和实体入口的访问归属。 */
  async ({ browser, request, baseURL }): Promise<void> => {
    const first = await newStore(request);
    const second = await newStore(request, ["a3"]);
    const card = first.cards[0].cardId;
    const customer = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
    try {
      const page = await customer.newPage();
      const visits = watchVisits(page);
      // 历史表单参数不再影响选店，也不能把直接访问变成实体点位访问。
      await page.goto("/customer?point=" + card);
      await expect(page.getByRole("heading", { name: "选择门店" })).toBeVisible();
      await expect(page.locator("input, form")).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText(/点位码|扫码|NFC/);
      await expect(page.getByRole("link").filter({ hasText: first.merchant.name })).toHaveAttribute("href", home(first.merchant.id));
      const destination = page.getByRole("link").filter({ hasText: second.merchant.name });
      await expect(destination).toContainText(second.merchant.address);
      for (const width of [320, 390, 1440]) await noOverflow(page, width);
      expect(visits).toHaveLength(0);

      await destination.click();
      await expect(page).toHaveURL(/** 只选择门店，不附加实体点位。 */ url => url.pathname === home(second.merchant.id));
      await expect(page.getByRole("heading", { name: second.merchant.name, exact: true })).toBeVisible();
      await expect.poll(/** 等待线上入口提交访问。 */ () => visits.length).toBe(1);
      expect(visits[0].card).not.toBe(card);
      expect(visits[0].card).not.toBe(second.cards[0].cardId);

      await page.goto("/t/" + card);
      await expect(page.getByRole("heading", { name: first.merchant.name, exact: true })).toBeVisible();
      await expect.poll(/** 切换到原实体卡后，使用其真实来源。 */ () => visits.at(-1)?.card).toBe(card);
    } finally {
      await customer.close();
    }
  },
);
