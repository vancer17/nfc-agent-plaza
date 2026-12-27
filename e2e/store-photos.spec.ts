/** 商家上传、保存与撤销，匿名手机选店、看图和确认评论的完整回归。 */
import { expect, test, type Page } from "./fixtures";
import { mockNextDraft } from "./mock-a1-draft";
import type { ShopConfig, ShopPhoto } from "../src/domain/shops";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJklEQVR4nGM0nxjGQEvARFPTRy0YtWDUglELRi0YtWDUglELqAYACnIBTi10gaUAAAAASUVORK5CYII=", "base64");

/** 从浏览器文件选择器上传并等待已暂存的私有文件编号。 */
async function upload(page: Page, label: string, name: string): Promise<ShopPhoto> {
  const response = page.waitForResponse((value) => value.request().method() === "POST" && value.url().endsWith("/photos"));
  await page.getByLabel(label, { exact: true }).setInputFiles({ name, mimeType: "image/png", buffer: png });
  const received = await response;
  expect(received.status(), await received.text()).toBe(201);
  return (await received.json()).photo;
}

/** 等待公开配置写入完成，避免把编辑器的乐观状态当作顾客可见。 */
async function save(page: Page, name: string): Promise<ShopConfig> {
  const response = page.waitForResponse((value) => value.request().method() === "PUT" && value.url().includes("/api/merchant/shops/"));
  await page.getByRole("button", { name, exact: true }).click();
  const received = await response;
  expect(received.status(), await received.text()).toBe(200);
  return (await received.json()).shop;
}

/** 在照片菜单中选择可撤销的草稿操作，移除前额外确认。 */
async function photoAction(page: Page, label: string, name: string): Promise<void> {
  await page.getByRole("button", { name: label + "更多操作", exact: true }).click();
  await page.getByRole("button", { name, exact: true }).click();
  if (name === "移除照片") await page.getByRole("button", { name: "确认移除" }).click();
}

test("门店照片按店铺、对象与公开范围展示，顾客可独立完成评价", async ({ browser, page }) => {
  test.setTimeout(75_000);
  const name = "青禾相册-" + crypto.randomUUID().slice(0, 8);
  await page.goto("/merchant/stores");
  await page.getByRole("button", { name: "注册门店" }).click();
  await page.getByLabel("门店名称", { exact: true }).fill(name);
  await page.getByRole("button", { name: "登记并配置" }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const id = new URL(page.url()).pathname.split("/").pop()!;
  const origin = new URL(page.url()).origin;
  const customer = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
  const guest = await customer.newPage();
  const url = (photoId: string) => `/api/shop-photos/${id}/${photoId}?size=thumb`;
  try {
    const facade = await upload(page, "上传门店照片", "facade.png");
    await expect(page.getByRole("button", { name: "查看门店封面" }).locator("img")).toHaveAttribute("src", new RegExp(facade.id));
    const kitchen = await upload(page, "上传门店照片", "kitchen.png");
    await photoAction(page, "第 2 张门店照片", "隐藏照片");
    await page.getByRole("button", { name: "添加项目" }).click();
    await page.getByLabel("项目名称", { exact: true }).fill("葱油拌面");
    const dish = await upload(page, "上传项目照片", "noodles.png");
    await expect(page.getByRole("button", { name: "查看第 1 张项目照片" })).toBeVisible();
    await page.getByRole("button", { name: "应用到草稿", exact: true }).click();
    await page.getByRole("button", { name: "全店标签" }).click();
    const common = page.getByRole("dialog", { name: "全店标签" });
    await common.getByRole("button", { name: "添加标签", exact: true }).click();
    await common.getByLabel("标签内容").fill("服务友好");
    await common.getByRole("button", { name: "应用到草稿", exact: true }).click();
    expect((await customer.request.get(url(facade.id))).status()).toBe(404);
    await page.getByRole("checkbox", { name: "到店评价", exact: true }).check();
    const config = await save(page, "发布门店");
    expect((await customer.request.get(url(dish.id))).status()).toBe(200);
    expect((await customer.request.get(url(kitchen.id))).status()).toBe(404);
    const privateUrl = `/api/merchant/shops/${id}/photos/${kitchen.id}`;
    expect((await customer.request.get(privateUrl)).status()).toBe(401);
    expect((await page.request.get(privateUrl)).status()).toBe(200);
    const cardPath = "/t/" + config.cards[0].cardId;
    const visits: string[] = [];
    guest.on("request", (request) => {
      if (request.url().includes("/api/shop-visits/")) visits.push(request.postDataJSON().visitId);
    });
    const recorded = guest.waitForResponse(r => r.url().includes("/api/shop-visits/") && r.ok());
    await guest.goto(cardPath);
    await recorded;
    expect(await (await customer.request.get(cardPath)).text()).not.toContain(kitchen.id);
    const coverButton = guest.getByRole("button", { name: "查看完整封面", exact: true });
    const title = guest.getByRole("heading", { name, exact: true });
    const action = guest.getByRole("link", { name: "写到店评价" });
    for (const width of [320, 390, 1440]) {
      await guest.setViewportSize({ width, height: 844 });
      await expect(coverButton).toBeInViewport();
      await expect(action).toBeInViewport({ ratio: 1 });
      const picture = (await coverButton.boundingBox())!;
      const heading = (await title.boundingBox())!;
      expect(picture.width).toBeLessThanOrEqual(640);
      expect(picture.width / picture.height).toBeCloseTo(16 / 9, 1);
      if (width >= 800) {
        expect(heading.x).toBeGreaterThanOrEqual(picture.x + picture.width);
        expect(heading.y).toBeLessThan(picture.y + picture.height);
      } else expect(heading.y).toBeGreaterThanOrEqual(picture.y + picture.height);
      expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    // 开发模式可能为同一访问号重发记录；打开相册与项目详情不应发起新的触碰请求。
    expect(new Set(visits).size).toBe(1);
    const requestsBeforeGallery = visits.length;
    await coverButton.click();
    const viewer = guest.getByRole("dialog", { name: "完整封面" });
    await expect(viewer.getByRole("img")).toHaveAttribute("src", url(facade.id).split("?")[0]);
    await guest.keyboard.press("Escape");
    await expect(coverButton).toBeFocused();
    const item = guest.getByRole("button", { name: /葱油拌面/ });
    await item.click();
    const detail = guest.getByRole("dialog", { name: "葱油拌面" });
    await expect(detail.getByRole("img")).toHaveAttribute("src", url(dish.id).split("?")[0]);
    await detail.getByRole("button", { name: "关闭项目详情" }).click();
    expect(visits).toHaveLength(requestsBeforeGallery);
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.goto("/agents/experience-assistant");
    const directoryEntry = guest.locator("article").filter({ has: guest.getByRole("heading", { name, exact: true }) });
    await expect(directoryEntry.getByRole("img")).toHaveAttribute("src", url(facade.id));
    for (const width of [1440, 320, 390]) {
      await guest.setViewportSize({ width, height: 844 });
      const heading = (await guest.getByRole("heading", { name: "到店评价", exact: true }).boundingBox())!;
      const card = (await directoryEntry.boundingBox())!;
      expect(heading.x).toBeGreaterThanOrEqual(width >= 1200 ? (width - 1200) / 2 : 16);
      expect(card.x).toBeGreaterThanOrEqual(heading.x);
      expect(card.x + card.width).toBeLessThanOrEqual(width - 16);
    }
    await directoryEntry.getByRole("link", { name: /写评价/ }).click();
    await guest.locator("summary").filter({ hasText: "门店实景" }).click();
    await guest.getByRole("button", { name: "查看其他大图" }).click();
    const original = guest.getByRole("dialog", { name: "商家照片" });
    await expect(original).not.toContainText(/商家提供|拍摄于|更新于/);
    await expect(original.getByRole("img")).toHaveAttribute("src", url(facade.id).split("?")[0]);
    await guest.getByRole("button", { name: "关闭大图" }).click();
    await expect(guest.locator('img[src*="' + kitchen.id + '"]')).toHaveCount(0);

    const temporary = await upload(page, "上传门店照片", "temporary.png");
    await page.getByRole("button", { name: "取消修改" }).click();
    expect((await customer.request.get(url(temporary.id))).status()).toBe(404);
    expect((await customer.request.get(url(facade.id))).status()).toBe(200);
    await page.getByRole("button", { name: "更换封面" }).click();
    const newCover = await upload(page, "上传门店封面", "new-facade.png");
    await photoAction(page, "第 1 张门店照片", "移除照片");
    expect((await customer.request.get(url(newCover.id))).status()).toBe(404);
    await save(page, "保存修改");
    expect((await customer.request.get(url(newCover.id))).status()).toBe(200);
    expect((await customer.request.get(url(facade.id))).status()).toBe(404);

    await guest.getByRole("button", { name: "4 星", exact: true }).click();
    await guest.getByRole("button", { name: "查看项目照片大图" }).click();
    await expect(guest.getByRole("dialog").getByRole("img")).toHaveAttribute("src", url(dish.id).split("?")[0]);
    await guest.getByRole("button", { name: "关闭大图" }).click();
    await guest.getByRole("button", { name: /葱油拌面/ }).click();
    await guest.getByRole("button", { name: "服务友好", exact: true }).click();
    const modelReply = "来吃葱油拌面，感觉服务挺亲切。";
    await mockNextDraft(guest, modelReply);
    const generated = guest.waitForResponse((r) => r.url().endsWith("/api/generate"));
    await guest.getByRole("button", { name: "AI 整理反馈" }).click();
    const request = (await generated).request().postData()!;
    expect(request).not.toMatch(/照片|shop-photos|photo_/);
    const draft = await guest.getByRole("textbox", { name: "可编辑反馈草稿" }).inputValue();
    expect(draft).toBe(modelReply);
    await guest.getByRole("button", { name: "确认发送给商家" }).click();
    await expect(guest.getByRole("heading", { name: "反馈已送达" })).toBeVisible();

    await page.getByRole("button", { name: "管理葱油拌面" }).click();
    await photoAction(page, "第 1 张项目照片", "移除照片");
    await page.getByRole("button", { name: "应用到草稿", exact: true }).click();
    await save(page, "保存修改");
    expect((await customer.request.get(url(dish.id))).status()).toBe(404);
    await guest.goto(`/t/${config.cards[0].cardId}/experience`);
    await guest.getByRole("button", { name: "4 星", exact: true }).click();
    await expect(guest.getByRole("button", { name: "查看项目照片大图" })).toHaveCount(0);
    await expect(guest.getByRole("button", { name: /葱油拌面/ })).toBeVisible();
    await page.getByRole("button", { name: "更多操作", exact: true }).click();
    await page.getByRole("button", { name: "暂停门店", exact: true }).click();
    await save(page, "确认暂停");
    expect((await customer.request.get(url(newCover.id))).status()).toBe(404);
  } finally {
    await customer.close();
  }
});

test("注册封面和相册复用取景，取消不改图，应用保存后顾客首页与预览一致", async ({page}) => {
  test.setTimeout(85_000);
  const name = "取景验收-" + crypto.randomUUID().slice(0, 8);
  await page.goto("/merchant/stores");
  await page.getByRole("button", { name: "注册门店" }).click();
  const registration = page.getByRole("dialog", { name: "注册门店" });
  await registration.getByLabel("门店名称").fill(name);
  await registration.locator('input[type="file"]').setInputFiles({ name: "shop.png", mimeType: "image/png", buffer: png });
  await registration.getByRole("button", {name:"调整封面取景"}).click();
  const editor = page.getByRole("dialog", {name:"封面取景"});
  const frame = editor.locator("[data-cover-frame]");
  await expect(frame).toHaveAttribute("data-fit","contain");
  await editor.getByRole("button",{name:"铺满裁剪"}).click();
  await editor.getByRole("slider").press("End");
  await expect(editor.getByRole("slider")).toHaveValue("3");
  await frame.press("ArrowLeft");
  await editor.getByRole("button", { name: "确定", exact: true }).click();
  const draft = await save(page, "登记并配置");
  const original = draft.photos[0];
  expect(original.coverView).toMatchObject({ fit:"cover", zoom:3 });
  if (original.coverView?.fit === "cover") expect(original.coverView.x).toBeGreaterThan(.5);
  await expect(page.getByRole("heading",{ name, exact:true })).toBeVisible();
  const drawer = page.getByRole("region", { name: "门店封面" });
  await drawer.getByRole("button", { name: "调整封面取景" }).click();
  await editor.getByRole("button", { name: "完整展示" }).click();
  await expect(frame).toHaveAttribute("data-fit","contain");
  await editor.getByRole("button", {name:"取消"}).click();
  await drawer.getByRole("button", {name:"调整封面取景"}).click();
  await expect(editor.getByRole("slider")).toHaveValue("3");
  await editor.getByRole("slider").press("Home");
  const box = (await frame.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 16, {steps:5});
  await page.mouse.up();
  await editor.getByRole("button", { name: "确定", exact: true }).click();
  await page.getByRole("button", {name:"预览门店首页"}).click();
  const preview = page.getByRole("dialog", {name:"门店首页预览"});
  const picture = preview.locator("[data-cover-frame] img");
  await expect(picture).toHaveCSS("object-fit", "cover");
  const position = await picture.evaluate(el => getComputedStyle(el).objectPosition);
  expect(position).not.toBe("50% 50%");
  await preview.getByRole("button",{name:"关闭预览"}).click();
  const published = await save(page, "发布门店");
  expect(published.photos[0].id).toEqual(original.id);
  expect(published.photos[0].coverView).toMatchObject({fit:"cover", zoom:1});
  await page.goto("/s/" + draft.merchant.id);
  for (const width of [390, 1440]) {
    await page.setViewportSize({width,height:844});
    await expect(page.locator("[data-cover-frame] img")).toHaveCSS("object-position",position);
  }
  await page.getByRole("button",{name:"查看完整封面"}).click();
  await expect(page.getByRole("dialog",{name:"完整封面"}).getByRole("img")).toHaveCSS("object-fit","contain");
});

test("封面与项目主图统一更换，隐藏图需确认公开，隐藏主图时自动回退", async ({ page, request }) => {
  test.setTimeout(90_000);
  const name = "主图验收-" + crypto.randomUUID().slice(0, 8);
  const response = await request.post("/api/merchant/shops", { data: { name, category: "other" } });
  expect(response.status()).toBe(201);
  const original: ShopConfig = (await response.json()).shop;
  const store = original.merchant.id;
  const root = "/merchant/stores/" + store;
  const customer = "/s/" + store;
  /** 只通过无需商户身份的顾客图片接口断言可见性。 */
  const photoUrl = (id: string): string => "/api/shop-photos/" + store + "/" + id;
  await page.goto(root);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const region = page.getByRole("region", { name: "门店封面", exact: true });
  const front = await upload(page, "上传门店封面", "front.png");
  await expect(region.getByRole("img")).toHaveAttribute("src", new RegExp(front.id));
  const interior = await upload(page, "上传门店照片", "inside.png");
  await photoAction(page, "第 2 张门店照片", "隐藏照片");
  await region.getByRole("button", { name: "更换封面" }).click();
  const hidden = page.getByRole("button", { name: /选择第 2 张照片.*已隐藏/ });
  await hidden.click();
  await page.getByRole("dialog", { name: /公开照片并设为封面/ }).getByRole("button", { name: "取消", exact: true }).click();
  await expect(hidden).toBeVisible();
  await hidden.click();
  await page.getByRole("button", { name: "公开并设为封面" }).click();
  await expect(region.getByRole("img")).toHaveAttribute("src", new RegExp(interior.id));
  await photoAction(page, "封面", "恢复自动");
  await expect(region.getByRole("img")).toHaveAttribute("src", new RegExp(front.id));
  await region.getByRole("button", { name: "更换封面" }).click();
  const replacement = await upload(page, "上传门店封面", "replacement.png");
  await expect(region.getByRole("img")).toHaveAttribute("src", new RegExp(replacement.id));

  await page.getByRole("button", { name: "添加项目" }).click();
  await page.getByLabel("项目名称", { exact: true }).fill("临窗工作室");
  const main = page.getByRole("dialog", { name: "主图取景" });
  const first = await upload(page, "上传项目照片", "first.png");
  const second = await upload(page, "上传项目照片", "second.png");
  const actions = page.getByRole("button", { name: "主图设置" });
  await actions.click();
  await page.getByRole("button", { name: "更换主图" }).click();
  await page.getByRole("button", { name: /选择第 2 张照片/ }).click();
  await actions.click();
  await page.getByRole("button", { name: "调整主图取景" }).click();
  await main.getByRole("button", { name: "铺满裁剪" }).click();
  const frame = main.locator("[data-cover-frame]");
  const box = await frame.boundingBox();
  expect(box && box.width / box.height).toBeCloseTo(3 / 2, 1);
  await main.getByRole("slider").press("End");
  await frame.press("ArrowRight");
  await main.getByRole("button", { name: "确定", exact: true }).click();
  await page.getByRole("button", { name: "应用到草稿", exact: true }).click();
  expect((await request.get(photoUrl(second.id))).status()).toBe(404);
  await page.reload();
  await page.getByRole("button", { name: "恢复修改" }).click();
  const published = await save(page, "发布门店");
  expect(published.photos.map(/** 指定操作不重排或复制相册。 */ (photo): string => photo.id))
    .toEqual([front.id, interior.id, replacement.id, first.id, second.id]);
  expect(published.photos.every(/** 仅确认公开，未开通碰卡出片。 */ (photo): boolean => photo.visible && !photo.a2Enabled)).toBe(true);
  expect(published.photos.filter(/** 只有一张门店封面。 */ (photo): boolean => photo.cover)).toEqual([published.photos[2]]);
  expect(published.items[0].mainPhotoId).toBe(second.id);
  expect(published.photos[4].coverView).toMatchObject({ fit: "cover", zoom: 3 });
  await page.goto(customer);
  await expect(page.getByRole("button", { name: "查看完整封面" }).locator("img")).toHaveAttribute("src", photoUrl(replacement.id));
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", new RegExp(replacement.id));
  await expect(page.getByRole("button", { name: "相册 3", exact: true })).toBeVisible();
  const project = page.getByRole("button", { name: /临窗工作室/ });
  await expect(project.locator("img")).toHaveAttribute("src", photoUrl(second.id) + "?size=thumb");
  await expect(project.locator("[data-cover-frame]")).toHaveAttribute("data-fit", "cover");
  await project.click();
  const details = page.getByRole("dialog", { name: "临窗工作室" });
  await expect(details.getByRole("img")).toHaveAttribute("src", photoUrl(second.id));
  await details.getByRole("button", { name: "上一张" }).click();
  await expect(details.getByRole("img")).toHaveAttribute("src", photoUrl(first.id));
  await page.goto(root);
  await page.getByRole("button", { name: "管理临窗工作室" }).click();
  await photoAction(page, "第 2 张项目照片", "隐藏照片");
  await expect(actions).toBeVisible();
  await page.getByRole("button", { name: "应用到草稿", exact: true }).click();
  const updated = await save(page, "保存修改");
  expect(updated.items[0].mainPhotoId).toBeNull();
  expect((await request.get(photoUrl(second.id))).status()).toBe(404);
  const html = await page.goto(customer);
  expect(await html?.text()).not.toContain(second.id);
  await expect(project.locator("img")).toHaveAttribute("src", photoUrl(first.id) + "?size=thumb");
});

/** 顾客在主页横向浏览全部缩略图，再用单指和双指操作原图。 */
test("手机相册可直接滑到末尾，双指放大后拖动不翻页，切图保留键盘焦点", async ({ browser, request, baseURL }) => {
  const created = await request.post("/api/merchant/shops", { data: { name: "横滑相册", category: "other" } });
  expect(created.status()).toBe(201);
  const shop: ShopConfig = (await created.json()).shop;
  const id = shop.merchant.id;
  const endpoint = "/api/merchant/shops/" + id;
  const photos: ShopPhoto[] = [];
  for (let i = 0; i < 5; i++) {
    const result = await request.post(endpoint + "/photos", {
      multipart: { file: { name: i + ".png", mimeType: "image/png", buffer: png } },
    });
    expect(result.status()).toBe(201);
    const { photo } = await result.json();
    photos.push({ ...photo, category: "other", visible: true, cover: i === 0 });
  }
  const published = await request.put(endpoint, { data: { ...shop, photos, status: "active", enabledApps: [] } });
  expect(published.status(), await published.text()).toBe(200);

  const context = await browser.newContext({ baseURL, isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  try {
    const phone = await context.newPage();
    const session = await context.newCDPSession(phone);
    /** 从浏览器输入层派发多触点，检验原生滚动、指针捕获和手势冲突。 */
    async function gesture(y: number, start: number[], end: number[]): Promise<void> {
      for (let step = 0; step <= 8; step++) {
        await session.send("Input.dispatchTouchEvent", {
          type: step ? "touchMove" : "touchStart",
          touchPoints: start.map(/** 保持各触点编号不变。 */ (x, i) => ({ x: x + (end[i] - x) * step / 8, y, id: i + 1 })),
        });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await phone.goto("/s/" + id);
    const buttons = phone.getByRole("button", { name: /浏览第/ });
    await expect(buttons).toHaveCount(5);
    const last = buttons.last();
    await expect(last).toHaveAccessibleName(/第 1 张门店照片/);
    await expect(last).not.toBeInViewport();
    const tile = (await buttons.first().boundingBox())!;
    for (let i = 0; i < 2; i++) await gesture(tile.y + tile.height / 2, [310], [58]);
    await expect(last).toBeInViewport({ ratio: .98 });
    await last.tap();
    const viewer = phone.getByRole("dialog", { name: "商家照片" });
    const image = viewer.getByRole("img");
    /** 原图地址和序号始终按存储顺序，摘要末尾的封面仍是第一张。 */
    const url = (i: number): string => "/api/shop-photos/" + id + "/" + photos[i].id;
    await expect(image).toHaveAttribute("src", url(0));
    const frame = viewer.locator("[data-zoom]");
    const rect = (await frame.boundingBox())!;
    const y = rect.y + rect.height / 2;
    await gesture(y, [310], [62]);
    await expect(image).toHaveAttribute("src", url(1));
    await gesture(y, [145, 245], [95, 295]);
    await expect(frame).toHaveAttribute("data-zoom", "200");
    await gesture(y, [300], [90]);
    await expect(image).toHaveAttribute("src", url(1));
    await expect(image).toHaveCSS("transform", /matrix\(2, 0, 0, 2, -/);
    await phone.touchscreen.tap(195, y);
    await phone.touchscreen.tap(195, y);
    await expect(frame).toHaveAttribute("data-zoom", "100");
    await gesture(y, [70], [275]);
    await expect(image).toHaveAttribute("src", url(0));
    const next = viewer.getByRole("button", { name: "下一张" });
    await next.focus();
    await phone.keyboard.press("Enter");
    await expect(image).toHaveAttribute("src", url(1));
    await expect(next).toBeFocused();
    await phone.keyboard.press("ArrowLeft");
    await expect(image).toHaveAttribute("src", url(0));
    await phone.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await phone.getByRole("button", { name: "查看完整相册" }).tap();
    await expect(phone.getByRole("dialog", { name: "门店相册" })).toBeVisible();
    await expect(phone.getByRole("group", { name: "照片分类" })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
