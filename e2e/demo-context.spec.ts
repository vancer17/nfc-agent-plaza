/**
 * Demo 的跨设备经营范围与顾客匿名任务验收。
 * 使用隔离数据库、合成图片和本地导出，不调用付费模型。
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { ShopConfig } from "../src/domain/shops";
import { reviewReady } from "../test/fixtures/review";

async function shopFixture(request: APIRequestContext): Promise<ShopConfig> {
  const created = await request.post("/api/merchant/shops", {
    data: { name: "跨设备验收-" + randomUUID().slice(0, 6), category: "restaurant" },
  });
  expect(created.status()).toBe(201);
  const draft: ShopConfig = (await created.json()).shop;
  const saved = await request.put("/api/merchant/shops/" + draft.merchant.id, {
    data: reviewReady({ ...draft, status: "active", enabledApps: ["a1", "a2", "a3"], a2SamplePack: "noodle" }),
  });
  expect(saved.status()).toBe(200);
  return (await saved.json()).shop;
}

async function pauseShop(request: APIRequestContext, id: string) {
  const url = "/api/merchant/shops/" + id;
  const response = await request.get(url);
  const { shop } = await response.json();
  expect((await request.put(url, { data: { ...shop, status: "paused" } })).status()).toBe(200);
}

function workPayload(cardId: string, name: string, assetId = "noodle-beef") {
  return { kind: "work", cardId, name, platform: "douyin",
    shots: [{ id: "opening", assetId, startFrame: 0, durationFrames: 30, text: "",
      muted: true, replaceable: false, fit: "cover" }] };
}

test("新设备恢复经营门店、反馈、B1入口和B2任务，修改与版本冲突跨设备一致", async ({ page, browser, baseURL }) => {
  const second = await browser.newContext({ baseURL });
  const customer = await browser.newContext({ baseURL });
  const shop = await shopFixture(page.request);
  const id = shop.merchant.id;
  try {
    const listing = await second.request.get("/api/merchant/shops");
    expect(listing.status()).toBe(200);
    expect(listing.headers()["set-cookie"]).toBeUndefined();
    expect((await listing.json()).shops.some((entry: ShopConfig) => entry.merchant.id === id)).toBe(true);
    const feedbackId = randomUUID();
    expect((await customer.request.post("/api/shop-visits/" + shop.cards[0].cardId, {
      data: { visitId: feedbackId, feedback: {
        score: 2, text: "上菜等得比较久，希望可以提前告诉我等待时间。", itemId: null, tagIds: [],
      } },
    })).status()).toBe(200);
    const workspace = await second.request.get("/api/b2/workspace?shop=" + id);
    expect((await workspace.json()).feedbacks.some((item: { id: string }) => item.id === feedbackId)).toBe(true);
    const created = await page.request.post("/api/b2/tasks", {
      data: { shopId: id, feedbackId, mode: "feedback" },
    });
    expect([200, 201]).toContain(created.status());
    const task = (await created.json()).task;
    const draft = "让您久等了，很抱歉。谢谢您提醒我们改进等待时间的沟通。";
    expect((await second.request.patch("/api/b2/tasks/" + task.id, {
      data: { action: "save_draft", revision: task.revision, draft },
    })).status()).toBe(200);
    expect((await (await page.request.get("/api/b2/tasks/" + task.id)).json()).task.draft).toBe(draft);
    await second.clearCookies();
    expect((await (await second.request.get("/api/b2/tasks/" + task.id)).json()).task.draft).toBe(draft);

    const freshPage = await second.newPage();
    await freshPage.goto("/merchant/stores");
    await expect(freshPage.locator("body")).toContainText(shop.merchant.name);
    await freshPage.goto("/agents/operation-diagnosis?shop=" + id);
    await expect(freshPage.locator("body")).toContainText(shop.merchant.name);
    await expect(freshPage.getByRole("heading", { name: "尚未登记门店", exact: true })).toHaveCount(0);
    await freshPage.goto("/agents/review-reply?shop=" + id + "&task=" + task.id);
    await expect(freshPage.getByRole("textbox", { name: "回复草稿", exact: true })).toHaveValue(draft);

    const changed = await second.request.put("/api/merchant/shops/" + id, {
      data: { ...shop, merchant: { ...shop.merchant, name: shop.merchant.name + "-已更新" } },
    });
    expect(changed.status()).toBe(200);
    const updated: ShopConfig = (await changed.json()).shop;
    expect((await (await page.request.get("/api/merchant/shops/" + id)).json()).shop.version).toBe(updated.version);
    expect((await page.request.put("/api/merchant/shops/" + id, { data: shop })).status()).toBe(409);
  } finally {
    await pauseShop(page.request, id);
    await second.close();
    await customer.close();
  }
});

test("经营C1的工程与媒体跨设备可用，顾客临时素材和续编仍对应各自会话", async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  const second = await browser.newContext({ baseURL });
  const firstGuest = await browser.newContext({ baseURL });
  const otherGuest = await browser.newContext({ baseURL });
  const shop = await shopFixture(page.request);
  const card = shop.cards[0].cardId;
  const temporary = mkdtempSync(join(tmpdir(), "demo-content-browser-"));
  try {
    const merchantLibrary = "/api/a2/projects?contentScope=merchant";
    expect((await page.request.get(merchantLibrary)).status()).toBe(200);
    const creation = await page.request.post("/api/a2/library?contentScope=merchant", {
      data: workPayload(card, "跨设备经营短片"),
    });
    expect(creation.status()).toBe(200);
    const work = (await creation.json()).record;
    const detail = "/api/a2/projects/" + work.id + "?contentScope=merchant";
    expect((await (await second.request.get(detail)).json()).record.id).toBe(work.id);

    const photo = join(temporary, "image.png");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=orange:s=160x100",
      "-frames:v", "1", "-threads", "1", photo]);
    const buffer = readFileSync(photo);
    const merchantUpload = await page.request.post("/api/a2/assets?contentScope=merchant", {
      multipart: { file: { name: "经营素材.png", mimeType: "image/png", buffer } },
    });
    expect(merchantUpload.status()).toBe(201);
    const merchantAsset = (await merchantUpload.json()).asset;
    expect(merchantAsset.url).toContain("contentScope=merchant");
    const media = await second.request.get(merchantAsset.url);
    expect(media.status()).toBe(200);
    expect(media.headers()["content-type"]).toContain("image/webp");

    for (const visitor of [firstGuest, otherGuest]) {
      expect((await visitor.request.get("/api/a2/library?cardId=" + card)).status()).toBe(200);
    }
    expect((await firstGuest.request.get("/api/a2/projects/" + work.id)).status()).toBe(404);
    expect((await firstGuest.request.get("/api/a2/assets/" + merchantAsset.id)).status()).toBe(404);
    const guestUpload = await firstGuest.request.post("/api/a2/assets", {
      multipart: { file: { name: "本次素材.png", mimeType: "image/png", buffer } },
    });
    expect(guestUpload.status()).toBe(201);
    const guestAsset = (await guestUpload.json()).asset;
    expect((await firstGuest.request.get(guestAsset.url)).status()).toBe(200);
    expect((await otherGuest.request.get(guestAsset.url)).status()).toBe(404);
    expect((await second.request.get("/api/a2/assets/" + guestAsset.id + "?contentScope=merchant")).status()).toBe(404);
    const guestCreation = await firstGuest.request.post("/api/a2/library", {
      data: workPayload(card, "顾客本次短片", guestAsset.id),
    });
    expect(guestCreation.status()).toBe(200);
    const guestWork = (await guestCreation.json()).record;
    expect((await otherGuest.request.get("/api/a2/projects/" + guestWork.id)).status()).toBe(404);
    expect((await second.request.get("/api/a2/projects/" + guestWork.id + "?contentScope=merchant")).status()).toBe(404);

    const merchantPage = await second.newPage();
    await merchantPage.goto("/agents/content-workspace?card=" + card);
    await expect(merchantPage.getByRole("link", { name: /跨设备经营短片/ })).toBeVisible();
    await expect(merchantPage.getByRole("link", { name: /顾客本次短片/ })).toHaveCount(0);
    await merchantPage.getByRole("link", { name: /跨设备经营短片/ }).click();
    await expect(merchantPage.getByRole("heading", { name: work.name, exact: true })).toBeVisible();
    await expect(merchantPage.getByRole("button", { name: "导出 MP4", exact: true })).toBeVisible();

    const guestPage = await firstGuest.newPage();
    await guestPage.goto("/agents/tap-video?card=" + card);
    await guestPage.getByRole("link", { name: "打开剪辑台", exact: true }).click();
    await expect(guestPage).toHaveURL(/contentScope=customer/);
    await expect(guestPage.getByRole("link", { name: /顾客本次短片/ })).toBeVisible();
    await expect(guestPage.getByRole("link", { name: /跨设备经营短片/ })).toHaveCount(0);
    await guestPage.getByRole("link", { name: /顾客本次短片/ }).click();
    await expect(guestPage.getByRole("heading", { name: guestWork.name, exact: true })).toBeVisible();

    const exported = await second.request.get("/api/a2/library/" + work.id + "/export?contentScope=merchant", { timeout: 60_000 });
    expect(exported.status()).toBe(200);
    expect(exported.headers()["content-type"]).toContain("video/mp4");
    expect((await exported.body()).length).toBeGreaterThan(100);
    await second.clearCookies();
    expect((await second.request.get(detail)).status()).toBe(200);
    expect((await firstGuest.request.get("/api/a2/projects?contentScope=arbitrary-owner")).status()).toBe(400);
  } finally {
    await pauseShop(page.request, shop.merchant.id);
    await second.close();
    await firstGuest.close();
    await otherGuest.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});
