/** 正式点位、真实 SQLite 以及独立顾客浏览器之间的匿名会员卡回归。 */
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "./fixtures";
import type { ShopConfig } from "../src/domain/shops";

async function newShop(page: Page): Promise<ShopConfig> {
  const response = await page.request.post("/api/merchant/shops", {
    data: { name: "临窗网咖·" + randomUUID().slice(0, 8), category: "internet_cafe" },
  });
  expect(response.status()).toBe(201);
  const { shop }: { shop: ShopConfig } = await response.json();
  const table = { ...shop.cards[0], pointLabel: "临窗桌台" };
  const counter = { ...table, pointId: randomUUID(), cardId: "", pointLabel: "收银台" };
  return saveShop(page, { ...shop, cards: [table, counter] });
}

async function saveShop(page: Page, shop: ShopConfig): Promise<ShopConfig> {
  const response = await page.request.put("/api/merchant/shops/" + shop.merchant.id, { data: shop });
  expect(response.ok()).toBe(true);
  return (await response.json()).shop;
}

test("仅开放碰入会：两题开卡、异点回访修改、两端核对首次与当前答案", async ({ page, browser, baseURL }) => {
  test.setTimeout(75_000);
  const shop = await newShop(page);
  const [table, counter] = shop.cards;
  const managerUrl = "/api/merchant/shops/" + shop.merchant.id;
  const customer = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const guest = await customer.newPage();
  try {
    await page.goto("/merchant/stores/" + shop.merchant.id);
    await page.getByRole("button", { name: "偏好问题", exact: true }).click();
    const preferences = page.getByRole("dialog", { name: "入会偏好问题" });
    await preferences.getByLabel("偏好问题", { exact: true }).fill("来上网时，你最看重什么？");
    for (const [index, label] of ["电脑配置", "网络稳定", "座位舒适", "上机价格"].entries()) {
      await preferences.getByRole("textbox", { name: "偏好选项 " + (index + 1), exact: true }).fill(label);
    }
    await preferences.getByRole("button", { name: "应用到草稿" }).click();
    await page.getByRole("checkbox", { name: "碰入会", exact: true }).check();
    await page.getByRole("button", { name: "发布门店" }).click();
    await page.getByRole("button", { name: "分享点位 · 临窗桌台" }).click();
    const drawer = page.getByRole("dialog", { name: "分享 · 临窗桌台" });
    const share = drawer.getByRole("combobox", { name: "体验与分享入口" });
    await expect(share.locator("option")).toHaveText(["门店首页", "碰入会"]);
    await share.selectOption("a3");
    await expect(drawer.getByRole("link", { name: /以顾客身份打开碰入会/ })).toHaveAttribute("href", new URL("/t/" + table.cardId + "/member", baseURL).href);
    const qr = drawer.locator('img[src*="/api/stores/entry/' + table.cardId + '/qr?app=a3"]');
    await expect.poll(/** 等待二维码位图解码成功。 */ () => qr.evaluate(/** 检查真实图片宽度。 */ (el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();
    expect((await customer.request.get("/api/stores/entry/" + table.cardId + "/qr?app=a1")).status()).toBe(404);
    const overview = "/merchant?shop=" + shop.merchant.id;
    await page.goto(overview);
    await expect(page.getByText("暂无匿名会员卡", { exact: true })).toBeVisible();

    await guest.goto("/t/" + table.cardId);
    await expect(guest.getByRole("link", { name: "写到店评价" })).toHaveCount(0);
    await guest.getByRole("link", { name: "加入本店会员" }).click();
    await expect(guest.getByRole("heading", { name: "你大概多久来一次？" })).toBeVisible();
    await guest.getByRole("button", { name: "平均每周至少一次", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "来上网时，你最看重什么？" })).toBeVisible();
    await guest.getByRole("button", { name: "电脑配置", exact: true }).click();
    await guest.getByRole("button", { name: "确认加入", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "已加入这家店" })).toBeVisible();
    expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    const cardUrl = "/api/a3/cards/" + table.cardId;
    const initial = (await (await customer.request.get(cardUrl)).json()).member;
    await guest.goto("/t/" + counter.cardId + "/member");
    await expect(guest.getByRole("heading", { name: "已加入这家店" })).toBeVisible();
    await guest.getByRole("button", { name: "修改偏好" }).click();
    await guest.getByRole("button", { name: "平均每周至少一次", exact: true }).click();
    await guest.getByRole("button", { name: "网络稳定", exact: true }).click();
    await guest.getByRole("button", { name: "保存修改" }).click();
    await expect(guest.getByRole("heading", { name: "已加入这家店" })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole("button", { name: "修改偏好" })).toBeVisible();
    const changed = (await (await customer.request.get(cardUrl)).json()).member;
    expect(changed).toMatchObject({ id: initial.id, joinedAt: initial.joinedAt, firstPointLabel: "临窗桌台",
      current: { preference: { label: "网络稳定" } } });

    await page.goto(overview);
    await page.getByRole("link", { name: "本周新增匿名会员卡，查看 1 张卡" }).click();
    await expect(page.getByRole("heading", { name: "会员卡明细" })).toBeVisible();
    const details = page.locator("#member-records");
    await expect(details).toContainText("临窗桌台");
    await expect(details).toContainText("电脑配置");
    await expect(details).toContainText("网络稳定");
    await page.goto("/merchant/touchpoints?shop=" + shop.merchant.id);
    await expect(page.getByRole("row", { name: /临窗桌台/ }).getByRole("link", { name: /累计新增 1 张卡/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /收银台/ }).getByRole("cell").nth(2)).toHaveText("0");

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/agents/tap-member");
    await page.getByRole("article").filter({ has: page.getByRole("heading", { name: shop.merchant.name }) })
      .getByRole("link", { name: /临窗桌台/ }).click();
    await expect(page.getByRole("navigation", { name: "工作台导航" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "你大概多久来一次？" })).toBeVisible();
    await page.getByRole("button", { name: "今天第一次来", exact: true }).click();
    await page.getByRole("button", { name: "座位舒适", exact: true }).click();
    const live: ShopConfig = (await (await page.request.get(managerUrl)).json()).shop;
    await saveShop(page, { ...live, enabledApps: [] });
    const blocked = page.waitForResponse(r => r.url().endsWith(cardUrl) && r.request().method() === "POST");
    await page.getByRole("button", { name: "确认加入", exact: true }).click();
    expect((await blocked).status()).toBe(409);
    await expect(page.getByRole("heading", { name: "已加入这家店" })).toHaveCount(0);
    expect((await customer.request.get(cardUrl)).status()).toBe(404);
    await page.goto(overview);
    await expect(page.getByRole("link", { name: "本周新增匿名会员卡，查看 1 张卡" })).toBeVisible();
    // 匿名会员卡不能恢复经营身份。
    expect((await customer.request.get(managerUrl)).status()).toBe(401);
    await guest.goto(overview);
    await expect(guest).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("next") === overview);
  } finally {
    await customer.close();
    const current: ShopConfig = (await (await page.request.get(managerUrl)).json()).shop;
    await saveShop(page, { ...current, status: "paused" });
  }
});
