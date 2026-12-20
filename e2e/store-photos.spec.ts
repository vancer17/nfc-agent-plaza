/** 商家上传、保存与撤销，匿名手机选店、看图和确认评论的完整回归。 */
import { expect, test, type Page } from "@playwright/test";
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

test("门店照片按店铺、对象与公开范围展示，顾客可独立完成评价",
  /** 从本地登记入口创建真实门店并检查顾客可见范围。 */
  async ({ browser, page }): Promise<void> => {
  test.setTimeout(75_000);
  const name = "青禾相册-" + crypto.randomUUID().slice(0, 8);
  await page.goto("/merchant/stores");
  await page.getByRole("button", { name: "添加门店", exact: true }).click();
  await page.getByLabel("门店名称", { exact: true }).fill(name);
  await page.getByRole("button", { name: "登记并配置" }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const id = new URL(page.url()).pathname.split("/").pop()!;
  const origin = new URL(page.url()).origin;
  const customer = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
  const guest = await customer.newPage();
  const url = (photoId: string) => `/api/shop-photos/${id}/${photoId}?size=thumb`;
  try {
    await page.getByRole("button", { name: "门店相册", exact: true }).click();
    const facade = await upload(page, "上传门店照片", "facade.png");
    const first = page.getByRole("dialog", { name: "第 1 张门店照片" });
    await page.getByRole("button", { name: "编辑第 1 张门店照片" }).click();
    await first.getByLabel("照片说明").fill("街口门头");
    await first.getByLabel("设为封面").check();
    await first.getByRole("button", { name: "完成", exact: true }).click();
    const kitchen = await upload(page, "上传门店照片", "kitchen.png");
    await page.getByRole("button", { name: "编辑第 2 张门店照片" }).click();
    const second = page.getByRole("dialog", { name: "第 2 张门店照片" });
    await second.getByLabel("照片分类").selectOption("kitchen");
    await second.getByLabel("照片说明").fill("内部厨房记录");
    await expect(second.getByLabel("可见范围")).toHaveValue("private");
    await second.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("button", { name: "评价对象", exact: true }).click();
    await page.getByRole("button", { name: "添加评价对象" }).click();
    await page.getByLabel("对象名称", { exact: true }).fill("葱油拌面");
    const dish = await upload(page, "上传对象照片", "noodles.png");
    await page.getByRole("button", { name: "编辑第 1 张对象照片" }).click();
    const itemPhoto = page.getByRole("dialog", { name: "第 1 张对象照片" });
    await itemPhoto.getByLabel("照片说明").fill("门店菜品图");
    await itemPhoto.getByLabel("可见范围").selectOption("public");
    await itemPhoto.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("button", { name: "完成", exact: true }).click();
    expect((await customer.request.get(url(facade.id))).status()).toBe(404);
    await page.getByRole("button", { name: "应用与入口" }).click();
    await page.getByRole("checkbox", { name: "到店评价", exact: true }).check();
    const config = await save(page, "发布门店");
    expect((await customer.request.get(url(dish.id))).status()).toBe(200);
    expect((await customer.request.get(url(kitchen.id))).status()).toBe(404);
    // Demo 管理端在新设备共享经营资料；上面的公开照片接口仍按顾客可见范围读取。
    expect((await customer.request.get(`/api/merchant/shops/${id}/photos/${kitchen.id}`)).status()).toBe(200);
    const cardPath = "/t/" + config.cards[0].cardId;
    const visits: string[] = [];
    guest.on("request", (request) => {
      if (request.url().includes("/api/shop-visits/")) visits.push(request.postDataJSON().visitId);
    });
    const recorded = guest.waitForResponse(r => r.url().includes("/api/shop-visits/") && r.ok());
    const landing = await guest.goto(cardPath);
    await recorded;
    expect(await landing!.text()).not.toContain(kitchen.id);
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
      expect(heading.y).toBeGreaterThanOrEqual(picture.y + picture.height);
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
    await directoryEntry.getByRole("link", { name: /写评论/ }).click();
    await guest.locator("summary").filter({ hasText: "门店实景" }).click();
    await guest.getByRole("button", { name: "查看街口门头大图" }).click();
    await expect(guest.getByRole("dialog", { name: "商家照片" })).toContainText("商家提供");
    await expect(guest.getByRole("img", { name: "街口门头", exact: true }).last()).toHaveAttribute("src", url(facade.id).split("?")[0]);
    await guest.getByRole("button", { name: "关闭大图" }).click();
    await expect(guest.getByText("内部厨房记录")).toHaveCount(0);

    const coverTab = page.getByRole("button", { name: "门店相册", exact: true });
    await coverTab.click();
    const temporary = await upload(page, "上传门店照片", "temporary.png");
    await page.getByRole("button", { name: "取消修改" }).click();
    expect((await customer.request.get(url(temporary.id))).status()).toBe(404);
    expect((await customer.request.get(url(facade.id))).status()).toBe(200);
    const newCover = await upload(page, "上传门店照片", "new-facade.png");
    await page.getByRole("button", { name: "编辑第 3 张门店照片" }).click();
    const nextCover = page.getByRole("dialog", { name: "第 3 张门店照片" });
    await nextCover.getByLabel("设为封面").check();
    await nextCover.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("button", { name: "编辑第 1 张门店照片" }).click();
    await first.getByRole("button", { name: "移除第 1 张照片" }).click();
    expect((await customer.request.get(url(newCover.id))).status()).toBe(404);
    await save(page, "保存修改");
    expect((await customer.request.get(url(newCover.id))).status()).toBe(200);
    expect((await customer.request.get(url(facade.id))).status()).toBe(404);

    await guest.getByRole("button", { name: "4 星", exact: true }).click();
    await guest.getByRole("button", { name: "查看门店菜品图大图" }).click();
    await expect(guest.getByRole("dialog")).toContainText("门店菜品图");
    await guest.getByRole("button", { name: "关闭大图" }).click();
    await guest.getByRole("button", { name: /葱油拌面/ }).click();
    await guest.getByRole("button", { name: "服务友好", exact: true }).click();
    const modelReply = "来吃葱油拌面，感觉服务挺亲切。";
    await mockNextDraft(guest, modelReply);
    const generated = guest.waitForResponse((r) => r.url().endsWith("/api/generate"));
    await guest.getByRole("button", { name: "生成评论草稿" }).click();
    const request = (await generated).request().postData()!;
    expect(request).not.toMatch(/照片|内部厨房记录|门店菜品图|街口门头/);
    const draft = await guest.getByRole("textbox", { name: "可编辑评论草稿" }).inputValue();
    expect(draft).toBe(modelReply);
    await guest.getByRole("button", { name: "确认这段表达" }).click();
    await expect(guest.getByRole("button", { name: "复制已确认文本" })).toBeVisible();

    await page.getByRole("button", { name: "评价对象", exact: true }).click();
    await page.getByRole("button", { name: "管理葱油拌面" }).click();
    await page.getByRole("button", { name: "编辑第 1 张对象照片" }).click();
    await page.getByRole("button", { name: "移除第 1 张照片" }).click();
    await page.getByRole("button", { name: "完成", exact: true }).click();
    await save(page, "保存修改");
    expect((await customer.request.get(url(dish.id))).status()).toBe(404);
    await guest.goto(`/t/${config.cards[0].cardId}/experience`);
    await guest.getByRole("button", { name: "4 星", exact: true }).click();
    await expect(guest.getByRole("button", { name: "查看门店菜品图大图" })).toHaveCount(0);
    await expect(guest.getByRole("button", { name: /葱油拌面/ })).toBeVisible();
    await save(page, "暂停门店");
    expect((await customer.request.get(url(newCover.id))).status()).toBe(404);
  } finally {
    await customer.close();
  }
});

test("注册封面和相册复用取景，取消不改图，应用保存后顾客首页与预览一致",
  /** 本地登记和相册编辑应共享封面取景结果。 */
  async ({ page }): Promise<void> => {
  test.setTimeout(85_000);
  const name = "取景验收-" + crypto.randomUUID().slice(0, 8);
  await page.goto("/merchant/stores");
  await page.getByRole("button", { name: "添加门店", exact: true }).click();
  const registration = page.getByRole("dialog", { name: "注册本地门店", exact: true });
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
  await editor.getByRole("button", { name:"预览取景" }).click();
  await expect(frame).not.toHaveAttribute("data-editing","true");
  await editor.getByRole("button", { name:"电脑" }).click();
  await editor.getByRole("button", { name:"应用取景" }).click();
  const draft = await save(page, "登记并配置");
  const original = draft.photos[0];
  expect(original.coverView).toMatchObject({ fit:"cover", zoom:3 });
  if (original.coverView?.fit === "cover") expect(original.coverView.x).toBeGreaterThan(.5);
  await expect(page.getByRole("heading",{ name, exact:true })).toBeVisible();
  await page.getByRole("button", {name:"门店相册", exact:true}).click();
  await page.getByRole("button", {name:"编辑第 1 张门店照片"}).click();
  const drawer = page.getByRole("dialog", {name:"第 1 张门店照片"});
  await drawer.getByRole("button", {name:"调整封面取景"}).click();
  await editor.getByRole("button", {name:"重置"}).click();
  await expect(frame).toHaveAttribute("data-fit","contain");
  await editor.getByRole("button", {name:"取消"}).click();
  await drawer.getByRole("button", {name:"调整封面取景"}).click();
  await expect(editor.getByRole("slider")).toHaveValue("3");
  await editor.getByRole("slider").press("Home");
  await editor.getByRole("button", {name:"重新居中"}).click();
  const box = (await frame.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 16, {steps:5});
  await page.mouse.up();
  await editor.getByRole("button", {name:"应用取景"}).click();
  await drawer.getByRole("button", {name:"完成", exact:true}).click();
  await page.getByRole("button", {name:"预览门店首页"}).click();
  const preview = page.getByRole("dialog", {name:"门店首页预览"});
  const picture = preview.locator("[data-cover-frame] img");
  await expect(picture).toHaveCSS("object-fit", "cover");
  const position = await picture.evaluate(el => getComputedStyle(el).objectPosition);
  expect(position).not.toBe("50% 50%");
  await preview.getByRole("button",{name:"关闭预览"}).click();
  const published = await save(page, "发布门店");
  expect(published.photos[0].id).toEqual(original.id);
  expect(published.photos[0].coverView).toMatchObject({fit:"cover", x:.5, zoom:1});
  await page.goto("/s/" + draft.merchant.id);
  for (const width of [390, 1440]) {
    await page.setViewportSize({width,height:844});
    await expect(page.locator("[data-cover-frame] img")).toHaveCSS("object-position",position);
  }
  await page.getByRole("button",{name:"查看完整封面"}).click();
  await expect(page.getByRole("dialog",{name:"完整封面"}).getByRole("img")).toHaveCSS("object-fit","contain");
});
