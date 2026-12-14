import { expect, test } from "@playwright/test";
import type { ShopConfig } from "../src/domain/shops";

test("顾客从两种入口恢复同一临时工程，暂停门店及其他匿名会话无法打开", async ({ request, page, browser }) => {
  const made = await request.post("/api/merchant/shops", { data: { name: "内容工作台验收店", category: "restaurant" } });
  expect(made.status()).toBe(201);
  const draft: ShopConfig = (await made.json()).shop;
  const shopUrl = "/api/merchant/shops/" + draft.merchant.id;
  const active = await request.put(shopUrl, { data: { ...draft, status: "active", enabledApps: ["a2"], a2SamplePack: "noodle" } });
  const shop: ShopConfig = (await active.json()).shop;
  const cardId = shop.cards[0].cardId;
  try {
    await page.request.get("/api/a2/projects");
    const creation = await page.request.post("/api/a2/library", { data: {
      name: "我的午餐剪辑", kind: "work", cardId, platform: "douyin",
      shots: [{ id: "clip", assetId: "noodle-beef", startFrame: 0, durationFrames: 90, text: "", muted: true, replaceable: false, fit: "cover" }],
    } });
    expect(creation.ok()).toBe(true);
    const work = (await creation.json()).record;
    const url = "/api/a2/projects/" + work.id;
    expect((await page.request.get("/api/a2/library/" + work.id + "/editor")).ok()).toBe(true);
    await page.goto("/agents/tap-video?card=" + cardId);
    await page.getByRole("link", { name: "打开剪辑台", exact: true }).click();
    await expect(page).toHaveURL(/contentScope=customer/);
    await expect(page.getByRole("heading", { name: "内容工作台", exact: true })).toBeVisible();
    const project = page.getByRole("link", { name: /我的午餐剪辑/ });
    await expect(project).toHaveCount(1);
    await project.click();
    await expect(page).toHaveURL(new RegExp("/projects/" + work.id));
    await expect(page.getByRole("heading", { name: work.name, exact: true })).toBeVisible();
    await page.reload();
    const exportButton = page.getByRole("button", { name: "导出 MP4" });
    await expect(exportButton).toBeInViewport({ ratio: 1 });
    await expect(exportButton).toHaveCSS("background-color", "rgb(49, 94, 251)");
    await expect(page.getByRole("group", { name: "字幕轨" })).toBeInViewport({ ratio: 1 });
    expect((await (await page.request.get(url)).json()).sourceJobId).toBe(null);

    const menu = page.getByRole("button", { name: "打开工作台导航" });
    await menu.click();
    const drawer = page.getByRole("dialog", { name: "工作台菜单" });
    await expect(drawer.getByRole("link", { name: "内容工作台" })).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Escape");
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const rail = page.locator(".b-workspace-rail");
      await expect(rail).toBeVisible();
      await expect(rail.getByRole("link", { name: "内容工作台" })).toHaveAttribute("aria-current", "page");
      await expect(exportButton).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    const rail = page.locator(".b-workspace-rail");
    await rail.getByRole("link", { name: "碰卡出片" }).click();
    await expect(page).toHaveURL("/agents/tap-video");
    await page.goBack();
    await expect(exportButton).toBeVisible();
    await expect(rail.getByRole("link", { name: "内容工作台" })).toHaveAttribute("aria-current", "page");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/t/" + cardId + "/video");
    await page.getByRole("link", { name: "打开剪辑台" }).click();
    await expect(page).toHaveURL(new RegExp("/t/" + cardId + "/studio(?:\\?|$)"));
    await project.click();
    await expect(page).toHaveURL(new RegExp("/t/" + cardId + "/studio/projects/" + work.id));
    await page.reload();
    await expect(exportButton).toBeInViewport({ ratio: 1 });
    await expect(menu).toHaveCount(0);
    await expect(page.locator(".b-workspace-rail")).toHaveCount(0);
    await page.getByRole("button", { name: "返回我的剪辑" }).click();
    await page.getByRole("link", { name: "返回 AI 帮我出片" }).click();
    await expect(page).toHaveURL("/t/" + cardId + "/video");

    const fresh = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      expect((await fresh.request.get(url)).status()).toBe(401);
      expect((await (await fresh.request.get("/api/a2/projects")).json()).projects).toEqual([]);
      expect((await fresh.request.get(url)).status()).toBe(404);
    } finally { await fresh.close(); }
  } finally {
    expect((await request.put(shopUrl, { data: { ...shop, status: "paused" } })).ok()).toBe(true);
  }
  expect((await page.request.get("/api/a2/projects?cardId=" + cardId)).status()).toBe(404);
  expect((await (await page.request.get("/api/a2/projects")).json()).projects).toEqual([]);
});
