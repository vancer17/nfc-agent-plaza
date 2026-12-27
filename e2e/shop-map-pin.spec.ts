/** 地点服务使用固定响应；地图交互、门店保存和 B1 的入口读取走正常路径。 */
import { expect, test, type Page } from "./fixtures";
import { resolveShopLocation } from "../src/domain/b1/shop-location";
import type { ShopConfig } from "../src/domain/shops";

const shopName = "湘江春精致湘菜";
const address = "杭州市萧山区蜀山街道御湖城农业局右（邮政银行边上）";
const venue = { pin: { label: "湘江春（蜀山店）", lat: 30.142, lng: 120.265, source: "amap", crs: "gcj02" },
  address: "杭州市萧山区蜀山街道", category: "湘菜", kind: "place" };
const landmark = { pin: { label: "御湖城", lat: 30.149, lng: 120.267, source: "osm", crs: "wgs84" },
  address: "杭州市萧山区蜀山街道", category: "住宅小区", kind: "landmark" };

async function openPicker(page: Page, {
  registeredAddress = address,
  regionBounds = true,
}: { registeredAddress?: string; regionBounds?: boolean } = {}) {
  const created = await page.request.post("/api/merchant/shops", { data: { name: shopName, category: "restaurant" } });
  expect(created.status()).toBe(201);
  const shop: ShopConfig = (await created.json()).shop;
  const path = "/api/merchant/shops/" + shop.merchant.id;
  const saved = await page.request.put(path, { data: { ...shop, merchant: { ...shop.merchant, address: registeredAddress } } });
  expect(saved.ok()).toBe(true);
  await page.route("**" + path + "/map-config", route => route.fulfill({ json: { baiduBrowserAk: null } }));
  const queries: {
    mode: string;
    city?: string;
    query?: string;
    point?: { lat: number; lng: number };
  }[] = [];
  await page.route("https://tile.openstreetmap.org/**", (route) => route.fulfill({ status: 200, contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j558AAAAASUVORK5CYII=", "base64") }));
  await page.route("**" + path + "/map-pin", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    queries.push(body);
    if (body.district === "朝阳区" && !body.city) {
      await route.fulfill({ json: { candidates: [], region: null, needsCity: true } });
      return;
    }
    if (body.mode === "reverse") {
      await route.fulfill({
        json: { area: { province: "浙江省", city: "杭州市", district: "萧山区" } },
      });
      return;
    }
    if (body.mode === "area") {
      await route.fulfill({ json: { city: body.city || "杭州市", district: body.district || "" } });
      return;
    }
    if (body.mode === "region") {
      const containment = body.focus ? { focusMatches: body.focus.lng > 120 && body.focus.lng < 121 } : {};
      await route.fulfill({ json: { candidates: [], region: { city: "杭州市", district: "萧山区",
        center: { lat: 30.145, lng: 120.26 }, ...(regionBounds ? { bbox: [120.1, 30.05, 120.46, 30.33] } : {}), zoom: 12 }, ...containment } });
      return;
    }
    if (body.mode === "suggest" && body.query === "招牌简称") {
      await route.fulfill({ json: { candidates: [], suggestions: [{ name: "湘江春", address: "杭州市萧山区", category: "关键词" }] } });
      return;
    }
    const candidates = body.query === "湘江春" ? [venue] : body.query === "御湖城" ? [landmark] : [];
    await route.fulfill({
      json: {
        candidates,
        ...(body.query === "未收录门店" && candidates.length === 0
          ? { provider: "osm", coverageLimited: true }
          : {}),
      },
    });
  });
  await page.goto("/merchant/stores/" + shop.merchant.id);
  await page.getByRole("button", { name: "在地图上标注" }).click();
  const dialog = page.getByRole("dialog", { name: "标注门店入口" });
  const input = dialog.getByRole("combobox", { name: "搜索门店或地标" });
  const confirm = dialog.getByRole("button", { name: "确认门店入口" });
  const read = async (): Promise<ShopConfig> => (await (await page.request.get(path)).json()).shop;
  return { dialog, input, confirm, read, queries, path };
}

test("标注门店入口：异地用户在登记城市选择候选，修改查询使旧点失效，保存后预览与 B1 共享位置", async ({ page }) => {
  const { dialog, input, confirm, read, queries } = await openPicker(page);
  await expect(input).toHaveValue("");
  await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(0);
  await expect(dialog.getByRole("button", {name:"搜门店"})).toHaveCount(0);
  await expect(dialog.getByRole("button", {name:"搜附近地标"})).toHaveCount(0);
  await expect(confirm).toBeDisabled();
  await input.fill("湘江春");
  await expect(dialog.getByRole("option", { name: /湘江春（蜀山店）/ })).toBeVisible();
  expect(queries.some((q) => q.mode === "suggest" && q.query === "湘江春" && /杭州|萧山/.test(q.city || ""))).toBe(true);
  await dialog.getByRole("option", { name: /湘江春（蜀山店）/ }).click();
  await expect(confirm).toBeEnabled();
  await input.fill("未收录门店");
  await expect(confirm).toBeDisabled();
  await input.press("Enter");
  await expect(dialog.getByText(/未找到|没有找到/).first()).toBeVisible();
  await expect(dialog.getByText(/备用地图收录有限/)).toBeVisible();
  await expect(confirm).toBeDisabled();
  expect((await read()).merchant.mapPin).toBeFalsy();

  await input.fill("湘江春");
  await input.press("Enter");
  await dialog.getByRole("option", { name: /湘江春（蜀山店）/ }).click();
  await confirm.click();
  expect((await read()).merchant.mapPin).toBeFalsy();
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect.poll(async () => (await read()).merchant.mapPin).toMatchObject({ lat: venue.pin.lat, lng: venue.pin.lng, crs: venue.pin.crs });
  await page.reload();
  await expect(page.getByRole("button", { name: "展开门店地图并调整位置" })).toBeVisible();
  const persisted = await read();
  expect(resolveShopLocation(persisted)).toMatchObject({ source: "shop", registeredAddress: address,
    center: { lat: venue.pin.lat, lng: venue.pin.lng, crs: venue.pin.crs } });
  await page.getByRole("button", { name: "调整位置", exact: true }).click();
  await dialog.getByRole("button", { name: "切换搜索城市" }).click();
  await dialog.getByRole("textbox", { name: "城市或区县" }).fill("苏州");
  await dialog.getByRole("textbox", { name: "城市或区县" }).press("Enter");
  await expect(confirm).toBeDisabled();
  await page.keyboard.press("Escape");
  expect((await read()).merchant.mapPin).toEqual(persisted.merchant.mapPin);
});

test("标注门店入口：拒绝定位后仍可用地标手动标记，地标中心不能直接保存", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: {
      getCurrentPosition: (_: unknown, reject: (err: { code: number }) => void) => reject({ code: 1 }) } });
  });
  const { dialog, input, confirm, read } = await openPicker(page);
  await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(dialog.getByRole("button", { name: "我在店附近" })).toHaveCount(0);
  await expect(confirm).toBeDisabled();
  await input.fill("未收录门店");
  await input.press("Enter");
  await expect(dialog.getByText(/未找到|没有找到/).first()).toBeVisible();
  await input.fill("御湖城");
  await input.press("Enter");
  await dialog.getByRole("option", { name: /御湖城/ }).click();
  await expect(confirm).toBeDisabled();
  const map = dialog.locator(".leaflet-container");
  const size = await map.boundingBox();
  expect(size).not.toBeNull();
  await map.click({ position: { x: Math.floor(size!.width / 2) + 24, y: Math.floor(size!.height / 2) + 20 } });
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect.poll(async () => (await read()).merchant.mapPin).toMatchObject({ source: "manual", crs: "wgs84" });
  const pin = (await read()).merchant.mapPin!;
  expect(pin.lat).toBeCloseTo(landmark.pin.lat, 2);
  expect(pin.lng).toBeCloseTo(landmark.pin.lng, 2);
  expect(pin).not.toMatchObject({ lat: landmark.pin.lat, lng: landmark.pin.lng });
});

test("标注门店入口：地址缺城市时用设备坐标反查，并直接用于门店搜索", async ({ page }) => {
  await page.context().grantPermissions(["geolocation"]);
  await page.context().setGeolocation({ latitude: 30.142, longitude: 120.265, accuracy: 80 });
  const { dialog, input, queries } = await openPicker(page, {
    registeredAddress: "蜀山街道御湖城农业局右（邮政银行边上）",
  });
  const city = dialog.getByRole("button", { name: "切换搜索城市" });
  await expect(city).toContainText("杭州市");
  await expect(city).toContainText("萧山区");
  expect(queries.some((query) => query.mode === "reverse" && query.point?.lat === 30.142)).toBe(true);
  await input.fill("湘江春");
  await expect(dialog.getByRole("option", { name: /湘江春（蜀山店）/ })).toBeVisible();
});

test("标注门店入口：晚到的定位反查不会覆盖经营者手动选择的城市", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: (ok: (position: Partial<GeolocationPosition>) => void) => {
          document.documentElement.dataset.locationRequested = "yes";
          window.addEventListener("deliver-test-position", () => ok({
            coords: { latitude: 30.142, longitude: 120.265, accuracy: 80 } as GeolocationCoordinates,
            timestamp: Date.now(),
          }), { once: true });
        },
      },
    });
  });
  const { dialog } = await openPicker(page, { registeredAddress: "" });
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/map-pin", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.mode === "reverse") {
      arrived.resolve();
      await release.promise;
      await route.fulfill({
        json: { area: { province: "浙江省", city: "杭州市", district: "萧山区" } },
      }).catch(() => undefined);
      return;
    }
    await route.fallback();
  });
  // 生产构建异步加载标注界面，等待定位回调注册后再模拟设备返回。
  await expect(page.locator("html")).toHaveAttribute("data-location-requested", "yes");
  await page.evaluate(/** 投递已等待的定位请求。 */ () => window.dispatchEvent(new Event("deliver-test-position")));
  await arrived.promise;
  const city = dialog.getByRole("button", { name: "切换搜索城市" });
  await city.click();
  const area = dialog.getByRole("textbox", { name: "城市或区县" });
  await area.fill("苏州市");
  await area.press("Enter");
  await expect(city).toContainText("苏州市");
  release.resolve();
  await page.waitForTimeout(200);
  await expect(city).toContainText("苏州市");
  await expect(city).not.toContainText("杭州市");
});

test("标注门店入口：晚到的旧联想不覆盖新候选，服务异常与零匹配分开展示", async ({ page }) => {
  const { dialog, input, confirm } = await openPicker(page);
  const pending = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  await page.route("**/map-pin", async (route) => {
    const body = route.request().postDataJSON();
    if (body.query === "上次查询") {
      pending.resolve();
      await released.promise;
      await route.fulfill({ json: { candidates: [landmark] } });
    } else if (body.query === "异常查询") {
      await route.fulfill({ status: 503, json: { error: "地点服务暂时不可用，请重试。" } });
    } else await route.fallback();
  });
  await input.fill("上次查询");
  await pending.promise;
  await input.fill("湘江春");
  await expect(dialog.getByRole("option", { name: /湘江春（蜀山店）/ })).toBeVisible();
  released.resolve();
  await expect(dialog.getByRole("option", { name: /御湖城/ })).toHaveCount(0);
  await input.fill("异常查询");
  await input.press("Enter");
  await expect(dialog.getByText("地点服务暂时不可用，请重试。")).toBeVisible();
  await expect(dialog.getByText(/未找到「异常查询」/)).toHaveCount(0);
  await expect(confirm).toBeDisabled();
});

test("首次标注自动显示异地设备蓝点，按登记城市搜索，手动外地坐标不能冒充门店", async ({ page }) => {
  const ctx = page.context();
  await ctx.grantPermissions(["geolocation"]);
  await ctx.setGeolocation({ latitude: 34.969443, longitude: 104.075338, accuracy: 80 });
  const { dialog, input, confirm, read, queries } = await openPicker(page);
  await expect(dialog.getByLabel("设备当前位置").first()).toBeVisible();
  await expect(dialog.getByRole("button", {name:"切换搜索城市"})).toContainText(/杭州/);
  await expect(input).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await expect.poll(() => dialog.locator("img.leaflet-tile").evaluateAll(imgs =>
    imgs.some(img => {
      const tile = (img as HTMLImageElement).src.match(/\/(\d+)\/(\d+)\/(\d+)\.png/);
      if (!tile) return false;
      const zoom = Number(tile[1]);
      const columns = 2 ** zoom;
      const x = Math.floor((104.075338 + 180) / 360 * columns);
      const lat = 34.969443 * Math.PI / 180;
      const y = Math.floor((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 * columns);
      return zoom >= 12 && Number(tile[2]) === x && Number(tile[3]) === y;
    }))).toBe(true);
  expect(queries.filter(q => q.mode === "suggest" || q.mode === "search")).toHaveLength(0);
  await dialog.getByText("输入已有坐标", {exact:true}).click();
  await dialog.getByRole("textbox", {name:"经度、纬度"}).fill("104.075338,34.969443");
  await dialog.getByRole("button", {name:"查看位置"}).click();
  await expect(dialog.getByText(/超出.*范围|超出.*区域|与.*区域.*不符/)).toBeVisible();
  await expect(confirm).toBeDisabled();
  expect((await read()).merchant.mapPin).toBeFalsy();
});

test("标注门店入口：同名区县提示补城市，纯文字联想需查询实际门店再挑选", async ({ page }) => {
  const { dialog, input, confirm } = await openPicker(page, { registeredAddress: "朝阳区示例路1号" });
  await input.fill("招牌简称");
  await input.press("Enter");
  await expect(dialog.getByText(/补充.*城市|选择.*城市|填写.*城市/).first()).toBeVisible();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "切换搜索城市" }).click();
  const area = dialog.getByRole("textbox", { name: "城市或区县" });
  await area.fill("杭州市 · 萧山区");
  await area.press("Enter");
  await input.fill("招牌");
  await input.fill("招牌简称");
  const hint = dialog.getByRole("option", { name: /湘江春.*关键词/ });
  await hint.click();
  await expect(confirm).toBeDisabled();
  const actual = dialog.getByRole("option", { name: /湘江春（蜀山店）/ });
  await expect(actual).toBeVisible();
  await actual.click();
  await expect(confirm).toBeEnabled();
});

test("设备位置晚于手动选中的候选抵达时，保留用户视野和待确认入口", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "geolocation", {configurable:true, value:{
      getCurrentPosition: (ok: (position: Partial<GeolocationPosition>) => void) => {
        document.documentElement.dataset.locationRequested = "yes";
        window.addEventListener("deliver-test-position", () => ok({
          coords:{latitude:34.969443, longitude:104.075338, accuracy:35} as GeolocationCoordinates,
          timestamp:Date.now(),
        }), {once:true});
      },
    }});
  });
  const {dialog, input, confirm, read} = await openPicker(page, {regionBounds:false});
  await expect(page.locator("html")).toHaveAttribute("data-location-requested","yes");
  await input.fill("湘江春");
  const candidate = dialog.getByRole("option", {name:/湘江春（蜀山店）/});
  await expect(candidate).toBeVisible();
  await expect(confirm).toBeDisabled();
  await candidate.click();
  await expect(confirm).toBeEnabled();
  const mapPane = dialog.locator(".leaflet-map-pane");
  const before = await mapPane.evaluate(el => getComputedStyle(el).transform);
  await page.evaluate(() => window.dispatchEvent(new Event("deliver-test-position")));
  await expect(confirm).toBeEnabled();
  await expect.poll(() => mapPane.evaluate(el => getComputedStyle(el).transform)).toBe(before);
  await confirm.click();
  await page.getByRole("button", {name:"保存草稿"}).click();
  await expect.poll(async () => (await read()).merchant.mapPin).toMatchObject({lat:venue.pin.lat,lng:venue.pin.lng,crs:"gcj02"});
});
