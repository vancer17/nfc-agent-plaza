/** 隔离分享服务的外部网络，以真实的门店、访问统计和页面验证平台入口。 */
import { expect, test } from "./fixtures";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "../src/lib/review-platforms";
import { REVIEW_FALLBACK_HASH } from "../src/lib/review-target";
import type { ShopConfig } from "../src/domain/shops";
import { reviewReady } from "../test/fixtures/review";

test("分店绑定、移除、试打开和独立平台评价", async ({ page, request, browser, baseURL }, info) => {
  test.setTimeout(60_000);
  const registered = await request.post("/api/merchant/shops", { data: { name: "云湖小馆", category: "restaurant" } });
  const draft: ShopConfig = (await registered.json()).shop;
  const id = draft.merchant.id;
  const endpoint = "/api/merchant/shops/" + id;
  const card = draft.cards[0].cardId;
  const active = reviewReady({ ...draft, status: "active", enabledApps: ["a1"] });
  expect((await request.put(endpoint, { data: active })).ok()).toBeTruthy();
  const mobile = info.project.name === "chromium-mobile";
  const userAgent = mobile ? "Mozilla/5.0 (Linux; Android 16) Mobile MicroMessenger/8" : undefined;
  const guest = await browser.newContext({ baseURL, userAgent, viewport: page.viewportSize() });
  const customer = await guest.newPage();
  const share = [
    { platform: "dianping", displayName: "大众点评", poiId: "TestBranch" },
    { platform: "meituan", displayName: "美团", poiId: "123456" },
    { platform: "douyin", displayName: "抖音", poiId: "7123456789012345678" },
  ].map(({ platform, displayName, poiId }) => ({
    platform, displayName, id: "record-" + platform, poiId, storeName: "云湖小馆", storeAddress: "南湖路 6 号",
    webUrl: reviewPlatformWebUrl(platform, poiId, "TestEncrypt"), ...reviewPlatformLinks(platform, poiId, "TestEncrypt"),
  }));
  try {
    await page.goto("/merchant/stores/" + id + "#store-entries");
    await page.getByRole("button", { name: "评价平台", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "第三方评价平台" });
    const field = drawer.getByLabel("门店分享内容");
    await field.fill("https://example.test/shop");
    await drawer.getByRole("button", { name: "解析链接" }).click();
    await expect(drawer.getByRole("alert")).toContainText("未识别");
    for (const target of share) {
      await page.route(endpoint + "/review-targets/resolve", route => route.fulfill({ json: { target } }), { times: 1 });
      await field.fill("【云湖小馆】" + target.webUrl);
      await drawer.getByRole("button", { name: "解析链接" }).click();
      const confirm = drawer.getByRole("button", { name: "确认绑定" });
      await expect(confirm).toBeDisabled();
      if (!mobile && target.platform === "dianping") {
        await drawer.getByRole("button", { name: "试打开" }).click();
        await expect(drawer.getByRole("img", { name: "大众点评 App 直链二维码" })).toBeVisible();
      }
      await drawer.getByLabel("我已核对，确认是本店").check();
      await confirm.click();
    }
    await expect(drawer.getByText("写评价页", { exact: true })).toHaveCount(2);
    await expect(drawer.getByText("门店页", { exact: true })).toBeVisible();
    expect(await drawer.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBeTruthy();
    await drawer.getByRole("button", { name: "应用到草稿" }).click();
    expect((await (await request.get(endpoint)).json()).shop.merchant.reviewTargets).toEqual([]);
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(page.getByText("门店配置已保存。")).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "评价平台", exact: true }).click();
    await drawer.getByRole("region", { name: "抖音" }).getByRole("button", { name: "移除" }).click();
    await expect(drawer.getByText("抖音", { exact: true })).toHaveCount(0);
    await drawer.getByRole("button", { name: "取消", exact: true }).click();

    await customer.goto("/t/" + card + "/experience");
    const open = customer.getByRole("button", { name: "选择评价平台" });
    await expect(open).toBeVisible();
    await customer.getByRole("button", { name: "1 星" }).click();
    const note = customer.getByRole("textbox", { name: /具体反馈/ });
    await note.fill("仅留在本页的反馈");
    await open.click();
    const sheet = customer.getByRole("dialog", { name: "选择评价平台" });
    for (const [index, label] of ["去大众点评写评价", "去美团写评价", "打开抖音门店"].entries()) {
      const recorded = customer.waitForResponse(response => response.url().endsWith("/api/shop-visits/" + card) &&
        response.request().postDataJSON()?.platform === share[index].platform);
      await sheet.getByRole("button", { name: label }).click();
      const response = await recorded;
      expect(response.ok()).toBeTruthy();
      expect(Object.keys(response.request().postDataJSON()).sort()).toEqual(["platform", "visitId"]);
      if (mobile) await expect(sheet.getByText(/右上角菜单/)).toBeVisible();
      else await expect(sheet.getByRole("img")).toHaveCount(1);
      await expect(sheet.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", share[index].webUrl);
    }
    // Android Chrome 未安装 App 时会在当前页增加一个没有 history.state 的锚点。
    await customer.evaluate(hash => { window.location.hash = hash; }, REVIEW_FALLBACK_HASH);
    await expect.poll(() => new URL(customer.url()).hash).toBe("");
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "关闭平台选择" }).click();
    await expect(open).toBeFocused();
    await expect(note).toHaveValue("仅留在本页的反馈");
    await page.goto("/merchant/touchpoints?shop=" + id);
    const stats = page.locator("section").filter({ has: page.getByRole("heading", { name: "评价平台入口点击" }) });
    await expect(stats.locator("dd")).toHaveText(["1 次", "1 次", "1 次"]);
    await page.goto("/merchant/reviews?shop=" + id);
    await expect(page.getByText("暂无反馈", { exact: true })).toBeVisible();
  } finally {
    await guest.close();
    const saved = (await (await request.get(endpoint)).json()).shop;
    await request.put(endpoint, { data: { ...saved, status: "paused" } });
  }
});
