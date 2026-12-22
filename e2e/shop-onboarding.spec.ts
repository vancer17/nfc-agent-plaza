/** 同一家真实门店的资料、照片、两个独立应用与顾客跨浏览器提交回归。 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { mockNextDraft } from "./mock-a1-draft";
import type { ShopConfig } from "../src/domain/shops";

const fixtureImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAACgAAAAgCAIAAADvz61XAAAAL0lEQVR4nO3NMQEAMAgAoLlIxrGUlS3g7wMFiK58F/7JKhaLxWKxWCwWi8Vi8WoAqrUBW4suKzYAAAAASUVORK5CYII=", "base64",
);
/** 构造同一份合成图片的独立上传文件，不依赖本机相册。 */
function picture(name: string): { name: string; mimeType: string; buffer: Buffer } {
  return { name: name + ".png", mimeType: "image/png", buffer: fixtureImage };
}

/** 在独立浏览器验证 Demo 共享管理、本店照片归属和跨站写入边界。 */
async function checkSharedAccess(request: APIRequestContext, active: ShopConfig, privateId: string): Promise<void> {
  const management = "/api/merchant/shops/" + active.merchant.id;
  const shared = await request.get(management);
  expect(shared.status()).toBe(200);
  expect((await shared.json()).shop).toEqual(active);
  expect((await request.get(management + "/photos/" + privateId)).status()).toBe(200);
  const crossSite = await request.put(management, { headers: { Origin: "https://other.example" }, data: active });
  expect(crossSite.status()).toBe(403);

  // 同一 Demo 下另开一家已发布门店，避免把草稿拒绝访问误当作跨店保护。
  const registered = await request.post("/api/merchant/shops", {
    data: { name: active.merchant.name + "分店", category: "restaurant" },
  });
  expect(registered.status()).toBe(201);
  const draft: ShopConfig = (await registered.json()).shop;
  const otherPath = "/api/merchant/shops/" + draft.merchant.id;
  const published = await request.put(otherPath, { data: { ...draft, status: "active" } });
  expect(published.status()).toBe(200);
  const other: ShopConfig = (await published.json()).shop;
  try {
    expect((await request.get(otherPath + "/photos/" + privateId)).status()).toBe(404);
    const crossShop = `/api/shop-photos/${other.merchant.id}/${active.photos[0].id}`;
    expect((await request.get(crossShop)).status()).toBe(404);
  } finally {
    expect((await request.put(otherPath, { data: { ...other, status: "paused" } })).status()).toBe(200);
  }
}

test("同一门店分别开通评价和出片，独立顾客确认评论并保存作品，关闭应用互不影响",
  /** 在独立设备验证共享管理、公开图片投影及顾客个人作品。 */
  async ({ page, browser, baseURL }): Promise<void> => {
  test.setTimeout(55_000);
  const guest = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const customer = await guest.newPage();
  try {
    const name = "青禾相册面馆·" + Date.now();
    await page.goto("/merchant/stores");
    await page.getByRole("button", { name: "添加门店", exact: true }).click();
    const registration = page.getByRole("dialog", { name: "注册本地门店", exact: true });
    await registration.getByRole("textbox", { name: "门店名称", exact: true }).fill(name);
    await registration.getByLabel(/门店封面/).setInputFiles(picture("门头"));
    await registration.getByRole("button", { name: "登记并配置" }).click();
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    const id = new URL(page.url()).pathname.split("/").at(-1);
    if (!id) throw new Error("登记后缺少门店编号");
    const management = "/api/merchant/shops/" + id;
    /** 以当前经营者读取已落库版本，避免以编辑态判定发布成功。 */
    async function read(): Promise<ShopConfig> {
      const response = await page.request.get(management);
      expect(response.status()).toBe(200);
      return (await response.json()).shop;
    }
    const draft = await read();
    expect(draft.photos).toHaveLength(1);
    expect(draft.enabledApps).toEqual([]);
    const code = draft.cards[0].cardId;
    const landing = "/t/" + code;
    const video = landing + "/video";
    const library = "/api/a2/library?cardId=" + code;
    const qrPath = "/api/stores/entry/" + code + "/qr";
    const coverUrl = `/api/shop-photos/${id}/${draft.photos[0].id}`;
    expect((await guest.request.get(coverUrl)).status()).toBe(404);
    await customer.goto("/agents/experience-assistant");
    await expect(customer.getByText(name, { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "门店相册", exact: true }).click();
    await page.getByLabel("上传门店照片").setInputFiles([picture("后厨"), picture("后厨留档")]);
    await page.getByRole("button", { name: "编辑第 2 张门店照片" }).click();
    const kitchen = page.getByRole("dialog", { name: "第 2 张门店照片" });
    const privateKitchen = page.getByRole("dialog", { name: "第 3 张门店照片" });
    await kitchen.getByLabel("照片说明").fill("明档操作台");
    await kitchen.getByLabel("照片分类").selectOption("kitchen");
    await kitchen.getByLabel("可见范围").selectOption("public");
    await kitchen.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("button", { name: "编辑第 3 张门店照片" }).click();
    await privateKitchen.getByLabel("照片说明").fill("后台留档");
    await privateKitchen.getByLabel("照片分类").selectOption("kitchen");
    await expect(privateKitchen.getByLabel("可见范围")).toHaveValue("private");
    await privateKitchen.getByRole("button", { name: "完成", exact: true }).click();

    await page.getByRole("button", { name: "评价对象", exact: true }).click();
    await page.getByRole("button", { name: "添加评价对象" }).click();
    await page.getByLabel("对象名称", { exact: true }).fill("葱油拌面");
    await page.getByRole("button", { name: "添加事实选项" }).click();
    await page.getByLabel("维度名称").fill("面条口感");
    await page.getByLabel("顾客可选描述").fill("面条有嚼劲");
    await page.getByLabel("上传对象照片").setInputFiles(picture("葱油面"));
    await page.getByRole("button", { name: "编辑第 1 张对象照片" }).click();
    const itemPhoto = page.getByRole("dialog", { name: "第 1 张对象照片" });
    await itemPhoto.getByLabel("照片说明").fill("本店葱油拌面");
    await itemPhoto.getByLabel("可见范围").selectOption("public");
    await itemPhoto.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("button", { name: "应用与入口" }).click();
    const a1 = page.getByRole("checkbox", { name: "到店评价", exact: true });
    const a2 = page.getByRole("checkbox", { name: "碰卡出片", exact: true });
    await a1.check();
    await page.getByRole("button", { name: "发布门店" }).click();
    const point = page.getByRole("group", { name: "点位入口 · " + draft.cards[0].pointLabel, exact: true });
    const mainEntry = point.getByRole("link", { name: "以顾客身份打开门店首页 · 新窗口", exact: true });
    await expect(mainEntry).toHaveAttribute("href", new URL(landing, baseURL).href);
    const share = point.getByRole("combobox", { name: "体验与分享入口", exact: true });
    await expect(share.locator("option")).toHaveText(["门店首页", "到店评价"]);
    expect((await guest.request.get(qrPath)).ok()).toBe(true);
    expect((await guest.request.get(qrPath + "?app=a2")).status()).toBe(404);
    expect((await guest.request.get(library)).status()).toBe(404);
    await share.selectOption("a1");
    const entry = point.getByRole("link", { name: "以顾客身份打开到店评价 · 新窗口", exact: true });
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute("href", new URL(landing + "/experience", baseURL).href);
    await expect(entry).toHaveAttribute("target", "_blank");
    const href = landing + "/experience";
    await page.getByRole("button", { name: "显示二维码" }).click();
    const qr = page.locator('img[src*="/api/stores/entry/' + code + '/qr?app=a1"]');
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    const active = await read();
    expect(active.status).toBe("active");
    expect(active.enabledApps).toEqual(["a1"]);
    expect((await guest.request.get(coverUrl)).headers()["content-type"]).toMatch(/image\/webp/);
    const privatePhoto = active.photos.find(/** 定位留档照片，避免误选其他私有照片。 */ photo => photo.caption === "后台留档");
    if (!privatePhoto) throw new Error("门店资料缺少留档照片");
    expect(privatePhoto.visible).toBe(false);
    const privateId = privatePhoto.id;
    expect((await guest.request.get(`/api/shop-photos/${id}/${privateId}`)).status()).toBe(404);
    await checkSharedAccess(guest.request, active, privateId);
    await customer.goto("/agents/experience-assistant");
    await expect(customer.getByRole("heading", { name, exact: true })).toBeVisible();
    const experience = await customer.goto(href);
    expect(experience?.status()).toBe(200);
    const html = await experience?.text();
    expect(html).toContain("明档操作台");
    expect(html).not.toContain(privateId);
    expect(html).not.toContain("后台留档");
    await customer.locator("summary").filter({ hasText: "门店实景" }).click();
    await customer.getByRole("button", { name: "查看明档操作台大图" }).click();
    await expect(customer.getByRole("dialog")).toContainText("商家提供");
    await customer.keyboard.press("Escape");
    await expect(customer.getByText("后台留档")).toHaveCount(0);
    await customer.getByRole("button", { name: "4 星" }).click();
    await customer.getByRole("button", { name: "葱油拌面", exact: true }).click();
    await expect(customer.getByRole("button", { name: "查看本店葱油拌面大图" })).toBeVisible();
    await customer.getByRole("button", { name: "面条有嚼劲", exact: true }).click();
    await mockNextDraft(customer, "这碗面嚼着挺合我意。");
    const generateRequest = customer.waitForRequest("**/api/generate");
    await customer.getByRole("button", { name: "生成评论草稿" }).click();
    const materials = (await generateRequest).postDataJSON().payload;
    expect(materials.itemId).toBe(active.items.find((item) => item.name === "葱油拌面")?.id);
    expect(materials.tagIds).toEqual([active.facts.find((fact) => fact.label === "面条有嚼劲")?.id]);
    expect(JSON.stringify(materials)).not.toMatch(/后厨|操作台|卫生/);
    const editor = customer.getByRole("textbox", { name: "可编辑评论草稿" });
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue("这碗面嚼着挺合我意。");
    const finalText = "葱油拌面的面条有嚼劲。";
    await editor.fill(finalText);
    const saved = customer.waitForResponse(/** 仅等待本次确认的反馈入库，排除同点位访问上报。 */
      response => response.url().endsWith("/api/shop-visits/" + code) && response.request().postDataJSON()?.feedback?.text === finalText);
    await customer.getByRole("button", { name: "确认这段表达" }).click();
    expect((await saved).status()).toBe(200);
    await expect(customer.getByRole("button", { name: "复制已确认文本" })).toBeVisible();
    const feedback = await page.context().newPage();
    await feedback.goto("/merchant/reviews?shop=" + id);
    const record = feedback.getByRole("article").filter({ hasText: finalText });
    await expect(record).toContainText(name);
    await record.getByRole("button", { name: "查看详情" }).click();
    await expect(feedback.getByRole("dialog", { name: "反馈详情" })).toContainText(finalText);

    await a2.check();
    await expect(page.getByLabel("出片样片")).toHaveValue("");
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(share.locator("option")).toHaveText(["门店首页", "到店评价", "碰卡出片"]);
    await share.selectOption("a2");
    await expect(point.getByRole("link", { name: "以顾客身份打开碰卡出片 · 新窗口", exact: true })).toHaveAttribute("href", new URL(video, baseURL).href);
    expect((await guest.request.get(qrPath + "?app=a2")).ok()).toBe(true);
    await customer.goto(landing);
    await expect(customer.locator('a[href="' + href + '"]')).toBeVisible();
    await customer.locator('a[href="' + video + '"]').click();
    await customer.getByRole("link", { name: "打开剪辑台" }).click();
    await expect(customer).toHaveURL("/t/" + code + "/studio?from=a2");
    await customer.getByRole("button", { name: "新建剪辑项目" }).click();
    await customer.getByLabel("选择上传文件").setInputFiles(picture("顾客拍摄"));
    await expect(customer.getByRole("button", {name:/顾客拍摄.png/})).toHaveAttribute("aria-pressed", "true");
    await customer.getByRole("textbox", {name:"作品名称"}).fill("到访剪影");
    await customer.getByRole("button", {name:"开始剪辑"}).click();
    await expect(customer).toHaveURL(url => url.pathname.startsWith("/t/" + code + "/studio/projects/"));
    await customer.getByRole("button", { name: "AI 帮我剪", exact: true }).click();
    await expect(customer.getByRole("form", {name:"AI 辅助剪辑"})).toBeVisible({timeout:30_000});

    await a1.uncheck();
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(share.locator("option")).toHaveText(["门店首页", "碰卡出片"]);
    await customer.goto("/agents/experience-assistant");
    await expect(customer.getByRole("heading", { name, exact: true })).toHaveCount(0);
    await customer.goto("/agents/tap-video");
    await expect(customer.getByRole("heading", { name, exact: true })).toBeVisible();
    await customer.goto(href);
    await expect(customer.getByRole("heading", { name: "这项服务暂未开放", exact: true })).toBeVisible();
    await expect(customer.getByRole("button", { name: "4 星" })).toHaveCount(0);
    expect((await guest.request.get(qrPath + "?app=a1")).status()).toBe(404);
    expect((await (await guest.request.get(library)).json()).works).toContainEqual(expect.objectContaining({ name: "到访剪影", cardId: code }));

    await page.getByRole("button", { name: "暂停门店" }).click();
    await expect(page.getByRole("button", { name: "恢复门店" })).toBeVisible();
    await customer.goto(href);
    await expect(customer.getByRole("heading", { name: "门店暂时暂停开放", exact: true })).toBeVisible();
    expect((await guest.request.get(coverUrl)).status()).toBe(404);
    expect((await guest.request.get(library)).status()).toBe(404);
    await page.getByRole("button", { name: "恢复门店" }).click();
    await expect(share.locator("option")).toHaveText(["门店首页", "碰卡出片"]);
    expect((await (await guest.request.get(library)).json()).works).toHaveLength(1);
    await page.getByRole("button", { name: "暂停门店" }).click();
    await expect(page.getByRole("button", { name: "恢复门店" })).toBeVisible();
  } finally { await guest.close(); }
});

test("手机共享门店清单正确显示筛选无结果，返回后保留门店和对象筛选",
  /** 验证演示账户直接登记本地门店，并在进入详情后保留筛选。 */
  async ({ page }): Promise<void> => {
  await page.setViewportSize({ width: 390, height: 844 });
  let federationRequests = 0;
  page.on("request", /** 演示部署不探测本机互联节点。 */ (request): void => {
    if (new URL(request.url()).pathname === "/api/federation") federationRequests++;
  });
  await page.goto("/merchant/stores");
  const register = page.getByRole("button", { name: "添加门店", exact: true });
  await expect(register).toHaveCount(1);
  await expect(page.getByRole("tab", { name: /门店清单|客流共享/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /共享客流|本机互联|接收邀请/ })).toHaveCount(0);
  await register.click();
  await expect(page.getByRole("dialog", { name: "注册本地门店", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /连接已有门店/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(register).toBeFocused();
  expect(federationRequests).toBe(0);

  const prefix = "移动端-" + crypto.randomUUID().slice(0, 8);
  const name = prefix + "-门店一";
  const create = async (storeName: string): Promise<ShopConfig> => {
    const response = await page.request.post("/api/merchant/shops", { data: { name: storeName, category: "restaurant" } });
    expect(response.status()).toBe(201);
    return (await response.json()).shop;
  };
  const selected = await create(name);
  const other = await create(prefix + "-门店二");
  const items = [
    { id: crypto.randomUUID(), merchantId: selected.merchant.id, type: "room", name: "临窗包厢", description: "" },
    { id: crypto.randomUUID(), merchantId: selected.merchant.id, type: "dish", name: "临窗套餐", description: "" },
  ];
  expect((await page.request.put("/api/merchant/shops/" + selected.merchant.id, { data: { ...selected, items } })).ok()).toBe(true);
  expect((await page.request.put("/api/merchant/shops/" + other.merchant.id, { data: { ...other, status: "paused" } })).ok()).toBe(true);
  await page.reload();
  const search = page.getByRole("searchbox", { name: "搜索门店名称" });
  const status = page.getByRole("combobox", { name: "筛选发布状态" });
  await search.fill(prefix);
  await status.selectOption("draft");
  await expect(page.getByRole("rowheader", { name })).toBeVisible();
  await expect(page.getByRole("rowheader", { name: other.merchant.name })).toHaveCount(0);
  await page.getByRole("link", { name: "管理" + name }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "评价对象", exact: true }).click();
  await page.getByRole("textbox", { name: "搜索对象名称" }).fill("临窗");
  await page.getByRole("combobox", { name: "按对象类型筛选" }).selectOption("room");
  const manageRoom = page.getByRole("button", { name: "管理临窗包厢" });
  await manageRoom.click();
  const drawer = page.getByRole("dialog", { name: "临窗包厢" });
  await expect(drawer).toBeVisible();
  await expect.poll(() => drawer.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(manageRoom).toBeFocused();
  await expect(page.getByRole("textbox", { name: "搜索对象名称" })).toHaveValue("临窗");
  await expect(page.getByRole("combobox", { name: "按对象类型筛选" })).toHaveValue("room");
  await expect(page.getByRole("rowheader", { name: "临窗套餐" })).toHaveCount(0);

  await page.getByRole("navigation", { name: "当前位置" }).getByRole("link", { name: "门店管理" }).click();
  await expect(search).toHaveValue(prefix);
  await expect(status).toHaveValue("draft");
  await search.fill("不存在的店名");
  await expect(page.getByText("没有符合条件的门店")).toBeVisible();
  await expect(page.getByRole("heading", { name: "尚未登记门店" })).toHaveCount(0);
  await page.getByRole("button", { name: "清除筛选" }).click();
  await expect(page.getByRole("rowheader", { name: other.merchant.name })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
