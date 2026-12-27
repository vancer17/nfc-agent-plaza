/**
 * 门店出片素材的跨端授权回归。经营者真实上传、编辑并保存，独立顾客会话只读主页与出片图库。
 * 不提交生成任务，不依赖外部模型。
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Response } from "@playwright/test";
import type { ShopConfig, ShopPhoto } from "../src/domain/shops";
import { expect, test, type APIRequestContext, type Page } from "./fixtures";

/** 将仓库内的样例图暂存为本门店照片，由正式保存接口校验文件归属。 */
async function seedPhoto(request: APIRequestContext, endpoint: string, name: string): Promise<ShopPhoto> {
  const result = await request.post(endpoint + "/photos", {
    multipart: { file: { name, mimeType: "image/webp", buffer: await readFile("public/a2/" + name) } },
  });
  expect(result.status(), await result.text()).toBe(201);
  return (await result.json()).photo;
}

/** 等待整店提交落库和草稿清除，避免页面重载时误读尚未提交的改动。 */
async function save(page: Page, endpoint: string): Promise<ShopConfig> {
  const response = page.waitForResponse(/** 只等待本店的整店保存。 */ (value: Response): boolean =>
    value.request().method() === "PUT" && value.url().endsWith(endpoint));
  const button = page.getByRole("button", { name: "保存修改", exact: true });
  await button.click();
  const result = await response;
  expect(result.status(), await result.text()).toBe(200);
  await expect(button).toHaveCount(0);
  return (await result.json()).shop;
}

test("出片素材支持撤回、独立上传标识与重载，授权只影响出片图库",
  /** 同时验证门店、项目、未授权照片和隐藏标识在两种顾客入口中的真实访问边界。 */
  async ({ page, request, playwright, baseURL }): Promise<void> => {
    test.setTimeout(90_000);
    const created = await request.post("/api/merchant/shops", {
      data: { name: "素材验收-" + randomUUID().slice(0, 8), category: "restaurant" },
    });
    expect(created.status()).toBe(201);
    const { shop }: { shop: ShopConfig } = await created.json();
    const id = shop.merchant.id;
    const endpoint = "/api/merchant/shops/" + id;
    const gate = await seedPhoto(request, endpoint, "window.webp");
    const bowl = await seedPhoto(request, endpoint, "bowl-arrives.webp");
    const other = await seedPhoto(request, endpoint, "beef.webp");
    const itemId = randomUUID();
    const initial: ShopConfig = {
      ...shop, status: "active", enabledApps: ["a2"],
      items: [{ id: itemId, merchantId: id, type: "space", name: "用餐区", description: "", mainPhotoId: bowl.id }],
      photos: [
        { ...gate, visible: true, cover: true },
        { ...bowl, visible: true, category: "item", itemId },
        { ...other, visible: true, category: "interior" },
      ],
    };
    const updated = await request.put(endpoint, { data: initial });
    expect(updated.status(), await updated.text()).toBe(200);
    const guest = await playwright.request.newContext({ baseURL });
    const card = shop.cards[0].cardId;
    const gallery = "/api/a2/generations?cardId=" + card;
    const materials = "/api/a2/shops/" + card + "/photos/";
    const album = "/api/shop-photos/" + id + "/";
    const open = page.getByRole("button", { name: "出片素材", exact: true });
    const drawer = page.getByRole("dialog", { name: "出片素材" });
    try {
      await page.goto("/merchant/stores/" + id);
      await open.click();
      await drawer.getByLabel("第 1 张照片的出片用途").selectOption("logo");
      await drawer.getByRole("button", { name: "取消", exact: true }).click();
      await expect(page.getByRole("button", { name: "保存修改" })).toHaveCount(0);
      await open.click();
      await expect(drawer.getByLabel("第 1 张照片的出片用途")).toHaveValue("off");
      await drawer.getByLabel("第 1 张照片的出片用途").selectOption("reference");
      await drawer.getByLabel("第 1 张照片的素材说明").fill("临街招牌");
      await drawer.getByLabel("筛选素材来源").selectOption("item:" + itemId);
      await drawer.getByLabel("第 2 张照片的出片用途").selectOption("reference");
      await drawer.getByLabel("选择品牌标识文件").setInputFiles("public/a2/scallion.webp");
      await drawer.getByRole("button", { name: "查看第 1 个新标识" }).click();
      const viewer = page.getByRole("dialog", { name: "查看素材" });
      await expect(viewer.getByRole("img")).toHaveAttribute("src", new RegExp(endpoint + "/photos/"));
      await viewer.getByRole("button", { name: "关闭大图" }).click();
      await drawer.getByRole("button", { name: "应用到草稿" }).click();
      expect(await (await guest.get(gallery)).json()).toMatchObject({ merchantPhotos: [], logos: [] });
      const saved = await save(page, endpoint);
      expect(saved.photos).toEqual([
        { ...initial.photos[0], a2Enabled: true, a2Role: "reference", caption: "临街招牌" },
        { ...initial.photos[1], a2Enabled: true, a2Role: "reference" },
        initial.photos[2],
        expect.objectContaining({ visible: false, cover: false, itemId: null, a2Role: "logo", a2Enabled: true }),
      ]);
      expect(saved.items[0].mainPhotoId).toBe(bowl.id);
      const logo = saved.photos[3].id;
      expect(await (await guest.get(gallery)).json()).toMatchObject({
        merchantPhotos: [{ id: gate.id, role: "storefront", name: "临街招牌" }, { id: bowl.id, role: "subject" }],
        logos: [{ id: logo }],
      });
      expect((await guest.get(materials + other.id)).status()).toBe(404);
      expect((await guest.get(materials + logo)).status()).toBe(200);
      expect((await guest.get(album + gate.id)).status()).toBe(200);
      expect((await guest.get(album + logo)).status()).toBe(404);
      const home = await guest.get("/s/" + id);
      expect(home.status()).toBe(200);
      expect(await home.text()).not.toContain(logo);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await open.click();
      await expect(drawer.getByLabel("第 1 张照片的素材说明")).toHaveValue("临街招牌");
      await expect(drawer.getByLabel("第 4 张照片的出片用途")).toHaveValue("logo");
      await drawer.getByRole("button", { name: "查看第 4 张素材照片" }).click();
      await expect(viewer.getByRole("img")).toHaveAttribute("src", endpoint + "/photos/" + logo);
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await drawer.getByLabel("第 4 张照片的出片用途").selectOption("off");
      await drawer.getByLabel("第 1 张照片的出片用途").selectOption("off");
      await drawer.getByRole("button", { name: "应用到草稿" }).click();
      const revoked = await save(page, endpoint);
      expect(revoked.photos[3]).toMatchObject({ id: logo, a2Role: "logo", a2Enabled: false, visible: false });
      expect((await guest.get(materials + logo)).status()).toBe(404);
      expect((await guest.get(materials + gate.id)).status()).toBe(404);
      expect((await guest.get(album + gate.id)).status()).toBe(200);
      expect(await (await guest.get(gallery)).json()).toMatchObject({ merchantPhotos: [{ id: bowl.id }], logos: [] });
    } finally {
      await guest.dispose();
      const { shop: current }: { shop: ShopConfig } = await (await request.get(endpoint)).json();
      await request.put(endpoint, { data: { ...current, status: "paused" } });
    }
  });
