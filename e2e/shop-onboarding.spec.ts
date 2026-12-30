/** 同一家真实门店的资料、照片、两个独立应用与顾客跨浏览器提交回归。 */
import { expect, test, type APIRequestContext } from "./fixtures";
import { mockNextDraft } from "./mock-a1-draft";
import type { ShopConfig } from "../src/domain/shops";

const fixtureImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAACgAAAAgCAIAAADvz61XAAAAL0lEQVR4nO3NMQEAMAgAoLlIxrGUlS3g7wMFiK58F/7JKhaLxWKxWCwWi8Vi8WoAqrUBW4suKzYAAAAASUVORK5CYII=", "base64",
);
/** 构造同一份合成图片的独立上传文件，不依赖本机相册。 */
function picture(name: string): { name: string; mimeType: string; buffer: Buffer } {
  return { name: name + ".png", mimeType: "image/png", buffer: fixtureImage };
}

/** 在已登录工作台验证本店照片归属和跨站写入边界。 */
async function checkSharedAccess(request: APIRequestContext, active: ShopConfig, privateId: string): Promise<void> {
  const management = "/api/merchant/shops/" + active.merchant.id;
  const shared = await request.get(management);
  expect(shared.status()).toBe(200);
  expect((await shared.json()).shop).toEqual(active);
  expect((await request.get(management + "/photos/" + privateId)).status()).toBe(200);
  const crossSite = await request.put(management, { headers: { Origin: "https://other.example" }, data: active });
  expect(crossSite.status()).toBe(403);

  // 同一账号下另开一家已发布门店，避免把草稿拒绝访问误当作跨店保护。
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

test("本店项目保存对外介绍和报价，重开抽屉后可设为暂不标价",
  /** 通过真实编辑器验证以人民币填写，门店按整数分保存并回填，清空报价不丢失介绍。 */
  async ({ page }): Promise<void> => {
    const response = await page.request.post("/api/merchant/shops", {
      data: { name: "青禾自习室·" + Date.now(), category: "other" },
    });
    expect(response.status()).toBe(201);
    const shop: ShopConfig = (await response.json()).shop;
    const path = "/api/merchant/shops/" + shop.merchant.id;
    await page.goto("/merchant/stores/" + shop.merchant.id);
    await page.getByRole("button", { name: "添加项目" }).click();
    await page.getByLabel("项目名称", { exact: true }).fill("窗边座位");
    await page.getByLabel("对外介绍（选填）").fill("配有独立台灯");
    const price = page.getByRole("combobox", { name: "价格", exact: true });
    await price.selectOption("fixed");
    await page.getByLabel("金额（元）").fill("12.50");
    await page.getByLabel("计价单位").fill("小时");
    const apply = page.getByRole("button", { name: "应用到草稿", exact: true });
    await apply.click();
    await expect(page.getByRole("row", { name: /窗边座位/ })).toContainText("12.5 元 / 小时");
    const save = page.getByRole("button", { name: "保存草稿", exact: true });
    await save.click();
    await expect(page.getByText("门店配置已保存。")).toBeVisible();
    const saved: ShopConfig = (await (await page.request.get(path)).json()).shop;
    expect(saved.items[0]).toMatchObject({ publicDescription: "配有独立台灯", price: { kind: "fixed", fen: 1250, unit: "小时" } });
    await page.reload();
    await page.getByRole("button", { name: "管理窗边座位" }).click();
    await expect(page.getByLabel("金额（元）")).toHaveValue("12.5");
    await price.selectOption("none");
    await apply.click();
    await save.click();
    await expect(page.getByText("门店配置已保存。")).toBeVisible();
    const updated: ShopConfig = (await (await page.request.get(path)).json()).shop;
    expect(updated.items[0]).toEqual({ ...saved.items[0], price: { kind: "none" } });
  });

test("同一门店分别开通评价和出片，独立顾客确认评论并保存作品，关闭应用互不影响",
  /** 在独立设备验证共享管理、公开图片投影及顾客个人作品。 */
  async ({ page, browser, baseURL }): Promise<void> => {
  test.setTimeout(55_000);
  const guest = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const customer = await guest.newPage();
  try {
    const name = "青禾相册面馆·" + Date.now();
    await page.goto("/merchant/stores");
    await page.getByRole("button", { name: "注册门店" }).click();
    const registration = page.getByRole("dialog", { name: "注册门店", exact: true });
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
    await page.getByLabel("上传门店照片").setInputFiles([picture("后厨"), picture("后厨留档")]);
    await page.getByRole("button", { name: "第 2 张门店照片更多操作", exact: true }).click();
    await page.getByRole("button", { name: "更改分类", exact: true }).click();
    const kitchen = page.getByRole("dialog", { name: "更改分类", exact: true });
    await kitchen.getByLabel("照片分类").selectOption("facility");
    await kitchen.getByRole("button", { name: "应用到草稿", exact: true }).click();
    await page.getByRole("button", { name: "第 3 张门店照片更多操作", exact: true }).click();
    await page.getByRole("button", { name: "隐藏照片", exact: true }).click();
    await expect(page.getByRole("button", { name: "查看第 3 张门店照片", exact: true })).toContainText("已隐藏");

    await page.getByRole("button", { name: "添加项目" }).click();
    await page.getByLabel("项目名称", { exact: true }).fill("葱油拌面");
    await page.getByRole("button", { name: "添加标签", exact: true }).click();
    await page.getByLabel("统计维度（选填）").fill("面条口感");
    await page.getByLabel("标签内容").fill("面条有嚼劲");
    await page.getByLabel("上传项目照片").setInputFiles(picture("葱油面"));
    await expect(page.getByRole("button", { name: "查看第 1 张项目照片", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "应用到草稿", exact: true }).click();
    expect((await read()).photos).toEqual(draft.photos);
    const a1 = page.getByRole("checkbox", { name: "到店评价", exact: true });
    const a2 = page.getByRole("checkbox", { name: "碰卡出片", exact: true });
    await a1.check();
    await page.getByRole("button", { name: "发布门店" }).click();
    const openShare = page.getByRole("button", { name: "分享点位 · " + draft.cards[0].pointLabel, exact: true });
    const point = page.getByRole("dialog", { name: "分享 · " + draft.cards[0].pointLabel, exact: true });
    await openShare.click();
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
    const qr = page.locator('img[src*="/api/stores/entry/' + code + '/qr?app=a1"]');
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    const active = await read();
    expect(active.status).toBe("active");
    expect(active.enabledApps).toEqual(["a1"]);
    expect((await guest.request.get(coverUrl)).headers()["content-type"]).toMatch(/image\/webp/);
    const storePhotos = active.photos.filter(/** 按门店相册顺序核对两张新增照片。 */ photo => photo.itemId === null);
    expect(storePhotos).toHaveLength(3);
    const [, facilityPhoto, privatePhoto] = storePhotos;
    expect(facilityPhoto).toMatchObject({ category: "facility", visible: true, caption: "", takenOn: "" });
    expect(privatePhoto).toMatchObject({ visible: false, caption: "", takenOn: "" });
    const dish = active.items.find(/** 核对照片与生成素材都归属本次添加的项目。 */ item => item.name === "葱油拌面");
    if (!dish) throw new Error("发布后缺少已添加的项目");
    const dishPhoto = active.photos.find(/** 按项目编号定位自动公开的项目照片。 */ photo => photo.itemId === dish.id);
    if (!dishPhoto) throw new Error("发布后缺少项目照片");
    expect(dishPhoto).toMatchObject({ category: "item", visible: true, caption: "", takenOn: "" });
    const privateId = privatePhoto.id;
    expect((await guest.request.get(`/api/shop-photos/${id}/${privateId}`)).status()).toBe(404);
    expect((await guest.request.get(management)).status()).toBe(401);
    await checkSharedAccess(page.request, active, privateId);
    await customer.goto("/agents/experience-assistant");
    await expect(customer.getByRole("heading", { name, exact: true })).toBeVisible();
    const experience = await customer.goto(href);
    expect(experience?.status()).toBe(200);
    const html = await experience?.text();
    expect(html).toContain(facilityPhoto.id);
    expect(html).toContain(dishPhoto.id);
    expect(html).not.toContain(privateId);
    expect(html).not.toContain("后厨留档");
    await customer.locator("summary").filter({ hasText: "门店实景" }).click();
    await customer.getByRole("button", { name: "查看工作区/设施大图", exact: true }).click();
    const viewer = customer.getByRole("dialog", { name: "商家照片" });
    await expect(viewer.getByRole("img")).toHaveAttribute("src", `/api/shop-photos/${id}/${facilityPhoto.id}`);
    await expect(viewer).not.toContainText(/商家提供|拍摄于|更新于/);
    await customer.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await expect(customer.locator(`img[src*="${privateId}"]`)).toHaveCount(0);
    await customer.getByRole("button", { name: "4 星" }).click();
    await customer.getByRole("button", { name: "葱油拌面", exact: true }).click();
    await customer.getByRole("button", { name: "查看项目照片大图", exact: true }).click();
    await expect(viewer.getByRole("img")).toHaveAttribute("src", `/api/shop-photos/${id}/${dishPhoto.id}`);
    await customer.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await customer.getByRole("button", { name: "面条有嚼劲", exact: true }).click();
    await mockNextDraft(customer, "这碗面嚼着挺合我意。");
    const generateRequest = customer.waitForRequest("**/api/generate");
    await customer.getByRole("button", { name: "AI 帮我写评价" }).click();
    const materials = (await generateRequest).postDataJSON().payload;
    expect(materials.itemId).toBe(dish.id);
    expect(materials.tagIds).toEqual([active.facts.find((fact) => fact.label === "面条有嚼劲")?.id]);
    expect(JSON.stringify(materials)).not.toMatch(/后厨|操作台|卫生/);
    const editor = customer.getByRole("textbox", { name: "可编辑评价草稿" });
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue("这碗面嚼着挺合我意。");
    const finalText = "葱油拌面的面条有嚼劲。";
    await editor.fill(finalText);
    const saved = customer.waitForResponse(/** 仅等待本次确认的反馈入库，排除同点位访问上报。 */
      response => response.url().endsWith("/api/shop-visits/" + code) && response.request().postDataJSON()?.feedback?.text === finalText);
    await customer.getByRole("button", { name: "仅发送给商家" }).click();
    expect((await saved).status()).toBe(200);
    await expect(customer.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
    const feedback = await page.context().newPage();
    await feedback.goto("/merchant/reviews?shop=" + id);
    const record = feedback.getByRole("article").filter({ hasText: finalText });
    await expect(record).toContainText(name);
    await record.getByRole("button", { name: "查看详情" }).click();
    await expect(feedback.getByRole("dialog", { name: "反馈详情" })).toContainText(finalText);

    await page.keyboard.press("Escape");
    await a2.check();
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(page.getByText("门店配置已保存。")).toBeVisible();
    await openShare.click();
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

    await page.keyboard.press("Escape");
    await a1.uncheck();
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(page.getByText("门店配置已保存。")).toBeVisible();
    await openShare.click();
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

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "更多操作", exact: true }).click();
    await page.getByRole("button", { name: "暂停门店" }).click();
    await page.getByRole("button", { name: "确认暂停" }).click();
    await expect(page.getByRole("button", { name: "恢复门店" })).toBeVisible();
    await customer.goto(href);
    await expect(customer.getByRole("heading", { name: "门店暂时暂停开放", exact: true })).toBeVisible();
    expect((await guest.request.get(coverUrl)).status()).toBe(404);
    expect((await guest.request.get(library)).status()).toBe(404);
    await page.getByRole("button", { name: "恢复门店" }).click();
    await openShare.click();
    await expect(share.locator("option")).toHaveText(["门店首页", "碰卡出片"]);
    expect((await (await guest.request.get(library)).json()).works).toHaveLength(1);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "更多操作", exact: true }).click();
    await page.getByRole("button", { name: "暂停门店" }).click();
    await page.getByRole("button", { name: "确认暂停" }).click();
    await expect(page.getByRole("button", { name: "恢复门店" })).toBeVisible();
  } finally { await guest.close(); }
});

test("手机共享门店清单正确显示筛选无结果，返回后保留门店和对象筛选", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/merchant/stores");
  const register = page.getByRole("button", { name: "注册门店" });
  await expect(register).toHaveCount(1);
  await register.click();
  await expect(page.getByRole("dialog", { name: "注册门店" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(register).toBeFocused();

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
    { id: crypto.randomUUID(), merchantId: selected.merchant.id, type: "space", name: "临窗包厢", description: "" },
    { id: crypto.randomUUID(), merchantId: selected.merchant.id, type: "product", name: "临窗套餐", description: "" },
    ...Array.from({ length: 5 }, (_, index) => ({
      id: crypto.randomUUID(), merchantId: selected.merchant.id, type: "service", name: "其他服务" + (index + 1), description: "",
    })),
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
  await page.getByRole("textbox", { name: "搜索项目" }).fill("临窗");
  await page.getByRole("combobox", { name: "按项目类型筛选" }).selectOption("space");
  const manageRoom = page.getByRole("button", { name: "管理临窗包厢" });
  await manageRoom.click();
  const drawer = page.getByRole("dialog", { name: "临窗包厢" });
  await expect(drawer).toBeVisible();
  await expect.poll(() => drawer.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(manageRoom).toBeFocused();
  await expect(page.getByRole("textbox", { name: "搜索项目" })).toHaveValue("临窗");
  await expect(page.getByRole("combobox", { name: "按项目类型筛选" })).toHaveValue("space");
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

test("窄屏下按需分享实体点位，偏好校验和撤销移除都不会意外发布",
  /** 多点位下核对草稿的边界，地址仍使用发布时的短码。 */
  async ({ page }): Promise<void> => {
    await page.setViewportSize({ width: 320, height: 660 });
    const response = await page.request.post("/api/merchant/shops", {
      data: { name: "沿街店-" + crypto.randomUUID().slice(0, 8), category: "restaurant" },
    });
    expect(response.status()).toBe(201);
    const shop: ShopConfig = (await response.json()).shop;
    const api = "/api/merchant/shops/" + shop.merchant.id;
    const cards = Array.from({ length: 12 }, /** 真实分配独立短码。 */ (_, i) => ({
      ...shop.cards[0], pointId: crypto.randomUUID(), pointLabel: "区位" + (i + 1), cardId: "",
    }));
    const write = await page.request.put(api, { data: { ...shop, cards, status: "active", enabledApps: ["a2"] } });
    expect(write.status()).toBe(200);
    const saved: ShopConfig = (await write.json()).shop;
    const requests: string[] = [];
    page.on("request", /** 不预取每一行的二维码和分享地址。 */ req => {
      if (req.url().includes("/api/stores/")) requests.push(new URL(req.url()).pathname);
    });
    await page.goto("/merchant/stores/" + shop.merchant.id + "#store-entries");
    const nav = page.getByRole("navigation", { name: "门店配置分区" });
    await expect(nav.locator("[aria-current=location]")).toHaveText("应用与入口");
    const save = page.getByRole("button", { name: "保存修改" });
    const preferences = page.getByRole("button", { name: "偏好问题" });
    const panel = page.getByRole("dialog", { name: "入会偏好问题" });
    await preferences.click();
    const second = panel.getByLabel("偏好选项 2", { exact: true });
    await second.fill(await panel.getByLabel("偏好选项 1", { exact: true }).inputValue());
    await panel.getByRole("button", { name: "应用到草稿" }).click();
    await expect(panel.getByRole("alert")).toContainText("重复");
    await expect(second).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(preferences).toBeFocused();
    await expect(save).toHaveCount(0);
    await page.getByRole("button", { name: "编辑点位 · 区位11", exact: true }).click();
    await page.getByRole("button", { name: "移除点位" }).click();
    await page.getByRole("button", { name: "确认移除" }).click();
    await expect(save).toBeVisible();
    const undo = page.getByRole("button", { name: "撤销移除" });
    await expect(undo).toBeFocused();
    await undo.click();
    await expect(save).toHaveCount(0);
    expect(requests).toEqual([]);
    await page.getByRole("button", { name: "分享点位 · 区位11", exact: true }).click();
    const point = saved.cards[10];
    await expect(page.getByLabel("顾客链接")).toHaveValue(new URL("/t/" + point.cardId, page.url()).href);
    await expect(page.getByAltText("顾客页面二维码")).toBeVisible();
    expect(requests).toEqual(["/api/stores/entry/" + point.cardId + "/share", "/api/stores/entry/" + point.cardId + "/qr"]);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(/** 窄屏页面没有被操作按钮撑宽。 */ () => document.documentElement.scrollWidth)).toBe(320);
    expect((await (await page.request.get(api)).json()).shop).toEqual(saved);
  });
