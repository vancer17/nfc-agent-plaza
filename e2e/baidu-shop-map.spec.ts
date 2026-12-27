/** 百度真实地点检索在隔离门店上按需运行，测试轨迹不保存地图凭据。 */
import { expect, test, type Page } from "./fixtures";
import { resolveShopLocation } from "../src/domain/b1/shop-location";
import type { ShopConfig } from "../src/domain/shops";
import { reviewReady } from "../test/fixtures/review";

test.use({ trace: "off", screenshot: "off", video: "off" });
const title = "湘江春精致湘菜";
const address = "萧山区蜀山街道御湖城农业局右（邮政银行边上）";

async function fixtureShop(page: Page) {
  const created = await page.request.post("/api/merchant/shops", {
    data: { name: title, category: "restaurant" },
  });
  expect(created.status()).toBe(201);
  const shop: ShopConfig = (await created.json()).shop;
  const api = "/api/merchant/shops/" + shop.merchant.id;
  const write = await page.request.put(api, { data: { ...shop, merchant: { ...shop.merchant, address } } });
  expect(write.ok()).toBeTruthy();
  const read = async (): Promise<ShopConfig> => (await (await page.request.get(api)).json()).shop;
  return { api, url: "/merchant/stores/" + shop.merchant.id, read };
}

test("百度 SDK 加载失败时仍能使用其他标注方式，旧位置不会自动提交", async ({ page }) => {
  const shop = await fixtureShop(page);
  await page.route("**" + shop.api + "/map-config", route => route.fulfill({ json: { baiduBrowserAk: "fixture-browser-key" } }));
  await page.route("https://api.map.baidu.com/api?**", route => route.abort("failed"));
  await page.route("**" + shop.api + "/map-pin", route => route.fulfill({ json: { candidates: [], region: null } }));
  await page.goto(shop.url);
  await page.getByRole("button", {name: "在地图上标注"}).click();
  const modal = page.getByRole("dialog", {name: "标注门店入口"});
  await expect(modal.getByRole("button", { name: "确认门店入口" })).toBeDisabled();
  await expect(modal.getByText(/未能加载|暂时不可用/).first()).toBeVisible();
  await modal.getByRole("button", { name: "其他标注方式" }).click();
  await expect(modal.getByRole("combobox", { name: "搜索门店或地标" })).toBeVisible();
  await modal.getByText("输入已有坐标").click();
  await expect(modal.getByLabel("经度、纬度")).toBeVisible();
  await page.keyboard.press("Escape");
  expect((await shop.read()).merchant.mapPin).toBeFalsy();
});

test("百度输入简称、确认 POI、微调入口、保存重开后预览与 B1 坐标一致", async ({ page, baseURL }) => {
  test.skip(process.env.B1_E2E_BAIDU_LIVE !== "1", "需要启用百度地图的独立测试服务");
  test.setTimeout(100_000);
  const origin = new URL(baseURL!);
  // These fixtures exercise genuine writes only on a separate localhost test registry.
  expect(["localhost", "127.0.0.1"]).toContain(origin.hostname);
  expect(origin.port).not.toBe("3000");
  const shop = await fixtureShop(page);
  if (process.env.B1_E2E_REGION_OFFLINE === "1") {
    await page.route("**" + shop.api + "/map-pin", (route) =>
      route.request().postDataJSON()?.mode === "region"
        ? route.fulfill({ status: 503, json: { error: "区域边界暂时不可用" } })
        : route.continue(),
    );
  }
  type Pos = { lat: number; lng: number };
  const conversions: { from: string; to: string; input: Pos; point: Pos }[] = [];
  page.on("response", async response => {
    if (!new URL(response.url()).pathname.endsWith("/map-pin") || !response.ok()) return;
    try {
      const body = response.request().postDataJSON();
      if (body?.mode !== "convert") return;
      const converted = await response.json();
      if (converted.point) conversions.push({from: body.from, to: body.to, input: body.point, point: converted.point});
    } catch { /* The dialog can cancel a pending preview on scope changes. */ }
  });
  await page.addInitScript(() => Object.defineProperty(navigator, "geolocation", {
    configurable: true, value: { getCurrentPosition: (_: unknown, fail: (error: { code: number }) => void) => fail({ code: 1 }) },
  }));
  await page.goto(shop.url);
  await page.getByRole("button", { name: "在地图上标注" }).click();
  const modal = page.getByRole("dialog", { name: "标注门店入口" });
  const input = modal.getByRole("combobox", { name: "搜索门店或地标" });
  const confirm = modal.getByRole("button", { name: "确认门店入口" });
  const venue = modal.getByRole("option", { name: /湘江春.*精致湘菜/ }).first();
  await expect(modal.getByLabel("百度地图选点")).toBeVisible();
  await expect(confirm).toBeDisabled();
  await expect(input).toHaveValue("");
  await expect(modal.getByRole("option")).toHaveCount(0);
  await expect(modal.getByRole("button", {name:"我在店附近"})).toHaveCount(0);
  await expect(modal.getByRole("button", {name:"搜附近地标"})).toHaveCount(0);
  await expect(confirm).toBeDisabled();
  await input.fill("湘江春");
  await expect(venue).toContainText(/御湖城|蜀山街道/, { timeout: 30000 });
  await venue.click();
  await expect(confirm).toBeEnabled();
  await input.fill("另一个地点");
  await expect(confirm).toBeDisabled();
  const area = modal.getByRole("textbox", { name: "城市或区县" });
  for (const [shortName, expectedScope] of [["杭州", /^杭州市$/], ["萧山", /杭州市.*萧山区/]] as const) {
    await modal.getByRole("button", {name:"切换搜索城市"}).click();
    await area.fill(shortName);
    await area.press("Enter");
    await expect(modal.getByRole("button", {name:"切换搜索城市"})).toContainText(expectedScope);
    await input.fill("");
    await input.fill("湘江春");
    await expect(venue).toContainText(/御湖城|蜀山街道/, { timeout: 20000 });
  }
  await input.fill("萧山区农业农村局");
  await input.press("Enter");
  await modal.getByRole("option", { name: /杭州市萧山区农业农村局/ }).first().click({timeout:20000});
  await expect(confirm).toBeDisabled();
  await input.fill(title);
  await input.press("Enter");
  await expect(venue).toBeVisible({ timeout: 20000 });
  await venue.click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(modal).not.toBeVisible();
  expect((await shop.read()).merchant.mapPin).toBeFalsy();
  await page.getByRole("button", {name: "保存草稿"}).click();
  await expect.poll(async () => (await shop.read()).merchant.mapPin).toMatchObject({ source: "baidu", crs: "gcj02" });
  const original = (await shop.read()).merchant.mapPin!;
  expect(original.providerPoiId).toEqual(expect.any(String));
  const converted = conversions.find(c => c.from === "bd09ll" && c.to === "gcj02" && Math.abs(c.point.lng - original.lng) < 0.00001);
  expect(converted).toBeDefined();
  expect(original.lat).toBeCloseTo(converted!.point.lat, 5);

  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await expect(page.getByRole("button", {name:"展开门店地图并调整位置"})).toBeVisible();
  await expect.poll(() => conversions.some(c => c.to === "bd09ll" && Math.abs(c.point.lng - converted!.input.lng) < 0.0001 && Math.abs(c.point.lat - converted!.input.lat) < 0.0001)).toBe(true);
  await page.getByRole("button", {name:"调整位置",exact:true}).click();
  await expect.poll(() => modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(confirm).toBeDisabled();
  const map = modal.getByLabel("百度地图选点");
  await expect(map).toBeVisible();
  await expect(modal.getByText("已保存入口", {exact:true})).toBeVisible();
  await expect(modal.getByRole("button", {name:"选取地图中心"})).toBeEnabled({timeout:12000});
  const marker = map.getByTitle(original.label, { exact: true });
  await marker.scrollIntoViewIfNeeded();
  const bounds = await marker.boundingBox();
  expect(bounds).toBeTruthy();
  const x = bounds!.x + bounds!.width / 2;
  const y = bounds!.y + bounds!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 35, y + 16, { steps: 12 });
  await page.mouse.up();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await page.getByRole("button", {name:"保存草稿"}).click();
  await expect.poll(async () => (await shop.read()).merchant.mapPin?.lng).not.toBe(original.lng);
  const persisted = await shop.read();
  const entrance = persisted.merchant.mapPin!;
  expect(entrance.crs).toBe("gcj02");
  expect(entrance.providerPoiId).toBeUndefined();
  expect(entrance.lat).toBeCloseTo(original.lat, 2);
  expect(entrance.lng).toBeCloseTo(original.lng, 2);
  expect(resolveShopLocation(persisted)).toMatchObject({
    source:"shop", registeredAddress:address, center:{lat:entrance.lat,lng:entrance.lng,crs:"gcj02"},
  });

  await page.getByRole("button", {name:"移除标注"}).click();
  await expect(page.getByText("入口已移除，保存后生效。")).toBeVisible();
  await page.getByRole("button", {name:"在地图上标注"}).click();
  await expect(input).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await expect(modal.getByText("已保存入口", {exact:true})).toHaveCount(0);
  await modal.getByRole("button", {name:"关闭地图选点"}).click();
  expect((await shop.read()).merchant.mapPin).toEqual(entrance);
  await page.getByRole("button", {name:"保存草稿"}).click();
  await expect.poll(async () => (await shop.read()).merchant.mapPin).toBeNull();
  await page.reload({waitUntil:"domcontentloaded"});
  await page.getByRole("button", {name:"在地图上标注"}).click();
  await expect(input).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await expect(modal.getByRole("option")).toHaveCount(0);
  expect(resolveShopLocation(await shop.read())).toMatchObject({source:"registered", registeredAddress:address});
  expect(resolveShopLocation(await shop.read()).center).toBeUndefined();
});

test("百度首次打开自动显示异地设备，输入前没有地点检索，手机从地图切换到列表再返回", async ({ page, baseURL }) => {
  test.skip(process.env.B1_E2E_BAIDU_LIVE !== "1", "需要启用百度地图的独立测试服务");
  test.setTimeout(65000);
  const origin = new URL(baseURL!);
  expect(["localhost", "127.0.0.1"]).toContain(origin.hostname);
  expect(origin.port).not.toBe("3000");
  await page.setViewportSize({width:390, height:844});
  await page.context().grantPermissions(["geolocation"]);
  await page.context().setGeolocation({latitude:31.2304, longitude:121.4737, accuracy:45});
  const shop = await fixtureShop(page);
  const terms: string[] = [];
  page.on("request", req => {
    const u = new URL(req.url());
    if (u.searchParams.get("qt") === "placesug") terms.push(u.searchParams.get("query") || "");
  });
  await page.goto(shop.url, {waitUntil:"domcontentloaded"});
  await page.getByRole("button", {name:"在地图上标注"}).click();
  const picker = page.getByRole("dialog", {name:"标注门店入口"});
  const input = picker.getByRole("combobox", {name:"搜索门店或地标"});
  const confirm = picker.getByRole("button", {name:"确认门店入口"});
  await expect(picker.getByTitle("设备当前位置", {exact:true}).first()).toBeVisible({timeout:18000});
  await expect(picker.getByRole("button", {name:"切换搜索城市"})).toContainText(/杭州市/);
  await expect(input).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await expect(picker.getByRole("option")).toHaveCount(0);
  expect(terms).toHaveLength(0);
  const idle = await input.boundingBox();
  expect(idle!.y).toBeGreaterThan(420);
  await input.fill("湘江春");
  await expect(picker.getByRole("option", {name:/湘江春.*精致湘菜/}).first()).toBeVisible({timeout:18000});
  const typing = await input.boundingBox();
  expect(typing!.y).toBeLessThan(250);
  expect(terms).toContain("湘江春");
  await picker.getByRole("button", {name:"返回地图"}).click();
  await expect(input).toBeVisible();
  await expect(picker.getByRole("option")).toHaveCount(0);
  expect((await input.boundingBox())!.y).toBeGreaterThan(420);
  await expect(confirm).toBeDisabled();
  expect((await shop.read()).merchant.mapPin).toBeFalsy();
});

test("顾客首页按需显示百度地图，展开、收起及变更屏宽后图钉持续居中", /** 核对单图门店的真实百度地图。 */ async ({ page, browser, baseURL }) => {
  test.skip(process.env.B1_E2E_BAIDU_LIVE !== "1", "需要启用百度地图的独立测试服务");
  test.setTimeout(55_000);
  const origin = new URL(baseURL!);
  expect(["localhost", "127.0.0.1"]).toContain(origin.hostname);
  expect(origin.port).not.toBe("3000");

  const fixture = await fixtureShop(page);
  const draft = await fixture.read();
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJklEQVR4nGM0nxjGQEvARFPTRy0YtWDUglELRi0YtWDUglELqAYACnIBTi10gaUAAAAASUVORK5CYII=", "base64");
  const upload = await page.request.post(fixture.api + "/photos", {
    multipart: { file: { name: "cover.png", mimeType: "image/png", buffer: image } },
  });
  expect(upload.status()).toBe(201);
  const { photo } = await upload.json();
  const published = await page.request.put(fixture.api, { data: {
    ...reviewReady({ ...draft, status: "active", enabledApps: ["a1"] }), photos: [{ ...photo, visible: true, cover: true }],
    merchant: { ...draft.merchant, mapPin: { lat: 30.23, lng: 120.15, crs: "gcj02", source: "baidu", label: "实测入口" } },
  } });
  expect(published.status()).toBe(200);
  const shop: ShopConfig = (await published.json()).shop;
  const customer = await browser.newContext({ baseURL, reducedMotion: "no-preference", viewport: { width: 1360, height: 900 } });
  try {
    const guest = await customer.newPage();
    const mapRequests: string[] = [];
    guest.on("request", req => {
      const url = new URL(req.url());
      if (url.pathname.startsWith("/api/shop-map/") || url.hostname === "api.map.baidu.com") mapRequests.push(url.pathname);
    });
    await guest.goto("/t/" + shop.cards[0].cardId);
    const map = guest.locator("[data-map-mode]");

    async function checkCenter(mode: "compact" | "expanded") {
      await expect(map).toHaveAttribute("data-map-mode", mode);
      await expect(map).toHaveAttribute("data-map-status", "ready", { timeout: 20_000 });
      // CSS 高度动画作用在地图外框。结束后对照页面中真实图钉尖端，独立于 SDK 的内部中心值。
      await map.evaluate(async element => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        await Promise.all((element.closest("[data-store-media]")?.getAnimations() ?? []).map(animation => animation.finished));
      });
      const marker = map.getByTitle(shop.merchant.name, { exact: true });
      await expect(marker).toBeVisible();
      await expect.poll(async () => {
        const [frame, icon] = await Promise.all([map.boundingBox(), marker.boundingBox()]);
        if (!frame || !icon) return Number.POSITIVE_INFINITY;
        const dx = icon.x + icon.width / 2 - (frame.x + frame.width / 2);
        const dy = icon.y + icon.height - (frame.y + frame.height / 2);
        return Math.max(Math.abs(dx), Math.abs(dy));
      }, { message: mode + "状态的可见入口图钉应在地图中心 8 像素内", timeout: 3500 }).toBeLessThanOrEqual(8);
    }
    const hero = guest.locator("header[data-media-mode]");
    const media = hero.locator("[data-store-media]");
    const addressButton = hero.getByRole("button", { name: address });
    await expect(hero).toHaveAttribute("data-media-mode", "album");
    await expect(map).toHaveCount(0);
    await expect(addressButton).toBeVisible();
    await expect(hero.getByRole("button", { name: /^相册/ })).toHaveCount(0);
    const desktop = (await media.boundingBox())!;
    expect((await addressButton.boundingBox())!.x).toBeGreaterThan(desktop.x + desktop.width);
    expect(mapRequests).toHaveLength(0);
    await addressButton.click();
    await checkCenter("expanded");
    await guest.getByRole("button", { name: "关闭地图" }).click();
    await expect(map).toHaveCount(0);
    await guest.getByRole("button", { name: "地图", exact: true }).click();
    await checkCenter("compact");
    expect(await media.boundingBox()).toEqual(desktop);
    await guest.getByRole("button", { name: "展开地图", exact: true }).click();
    await checkCenter("expanded");
    await guest.getByRole("button", { name: "关闭地图" }).click();
    await checkCenter("compact");
    await guest.setViewportSize({ width: 390, height: 844 });
    await checkCenter("compact");
    const mobile = (await media.boundingBox())!;
    expect(mobile.width / mobile.height).toBeCloseTo(16 / 9, 1);
    expect((await addressButton.boundingBox())!.y).toBeGreaterThan(mobile.y + mobile.height);
    await guest.getByRole("button", { name: "封面", exact: true }).click();
    await expect(map).toHaveCount(0);
    expect(await media.boundingBox()).toEqual(mobile);
    await guest.getByRole("button", { name: "地图", exact: true }).click();
    await checkCenter("compact");
    await addressButton.click();
    await checkCenter("expanded");
    await guest.setViewportSize({ width: 1360, height: 900 });
    await checkCenter("expanded");
    await guest.getByRole("button", { name: "关闭地图" }).click();
    await checkCenter("compact");
  } finally { await customer.close(); }
});
