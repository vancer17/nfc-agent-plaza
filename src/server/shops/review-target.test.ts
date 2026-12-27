// @vitest-environment node
/** 门店分享解析的链接、隐私、权限与网络边界。仅隔离外部网络，使用真实会话及临时门店库。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { POST as authenticate } from "@/app/api/auth/[action]/route";
import { POST } from "@/app/api/merchant/shops/[id]/review-targets/resolve/route";
import { reviewTargetIssue } from "@/domain/shops";
import * as links from "./review-link";
import { resolveReviewTarget } from "./review-target";
import { createShop, getShop } from "./store";

const signal = new AbortController().signal;
const dianping = "https://m.dianping.com/shopinfo/TestShop1";
const douyin = "https://aweme.snssdk.com/falcon/poi_mwa/poi_detail?poi_id=7234567891234567891";
const app = "imeituan://www.meituan.com/mrn?mrn_biz=meishi&mrn_entry=food-poi&mrn_component=food-poi&poiId=123456&poiIdEncrypt=Ab_c-12";
const meituan = "https://w.dianping.com/cube/evoke/meituan.html?url=" + encodeURIComponent(app);

let localAddress = "127.0.0.1";
vi.mock("node:dns", /** 在真实 TLS 建连路径中模拟平台域名被解析到内网。 */ () => ({
  /** 只替换系统 DNS 返回值，保留连接与地址判定逻辑。 */
  lookup(_host: string, _options: object, done: (error: null, address: string, family: number) => void): void {
    process.nextTick(done, null, localAddress, 4);
  },
}));

afterEach(/** 清空网络桩与临时环境，避免共享商户身份。 */ (): void => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("点评分享仅提取分店信息，去除来源参数，登录重定向必须指回同一门店", async (): Promise<void> => {
  const inspect = vi.spyOn(links, "inspectReviewLink").mockResolvedValueOnce(
    "/shopinfo/login-redirect?redir=" + encodeURIComponent(dianping.replace("https:", "http:")),
  );
  const target = await resolveReviewTarget("【测试餐厅】 ★★★★☆ 4.4 ¥61/人 城南商圈 湘菜 试验路1号（右侧）\n" +
    dianping + "?msource=app&user=secret", signal);
  expect(target).toMatchObject({
    platform: "dianping", displayName: "大众点评", poiId: "TestShop1", targetType: "review",
    storeName: "测试餐厅", storeAddress: "试验路1号（右侧）", webUrl: dianping,
    appUrl: "dianping://shopinfo?shopuuid=TestShop1", reviewAppUrl: "dianping://addreview?shopuuid=TestShop1",
  });
  expect(target.verifiedAt).toBeUndefined();
  expect(inspect.mock.calls[0][0].href).toBe(dianping);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(reviewTargetIssue(target)).toBeNull();
  inspect.mockResolvedValueOnce("/shopinfo/login-redirect?redir=" + encodeURIComponent(dianping + "2"));
  await expect(resolveReviewTarget(dianping, signal)).rejects.toMatchObject({ status: 422 });
  inspect.mockResolvedValueOnce("/shopinfo/error?title=missing");
  await expect(resolveReviewTarget(dianping, signal)).rejects.toMatchObject({ status: 422 });
});

it("美团旧短链先升级 HTTPS，保留餐饮入口但去掉电话、追踪和额外指令", async (): Promise<void> => {
  const inspect = vi.spyOn(links, "inspectReviewLink").mockResolvedValueOnce(
    meituan + encodeURIComponent("&redirect=https://outside.test") + "&utm_term=secret",
  ).mockResolvedValueOnce(undefined);
  const target = await resolveReviewTarget(
    "【测试餐厅】快来试试这家餐厅吧！ 【地址：测试区试验路1号】【电话：不应保留】@美团 http://dpurl.cn/aBc12?ref=secret", signal,
  );
  expect(target).toMatchObject({
    platform: "meituan", poiId: "123456", targetType: "review", appUrl: app, webUrl: meituan,
    storeName: "测试餐厅", storeAddress: "测试区试验路1号",
  });
  expect(target.reviewAppUrl).toBe("imeituan://www.meituan.com/mrn?mrn_biz=group&mrn_entry=review-edit-page" +
    "&mrn_component=review-edit-page&shopId=123456&refertype=164&referid=123456&bu_type=food");
  expect(JSON.stringify(target)).not.toMatch(/secret|电话|不应保留|outside/u);
  expect(inspect.mock.calls[0][0].href).toBe("https://dpurl.cn/aBc12");
  expect(inspect.mock.calls[1][0].href).toBe(meituan);
  expect(reviewTargetIssue(target)).toBeNull();
});

it("抖音地点长编号保留全部数字，裸链接不推测名称和地址", async (): Promise<void> => {
  const inspect = vi.spyOn(links, "inspectReviewLink").mockResolvedValue(undefined)
    .mockResolvedValueOnce(douyin + "&u_code=secret&ug_share_id=123");
  const target = await resolveReviewTarget(
    "4- 测试餐厅·总店，人均 ¥61，湘菜，戳链接查看地点详情 https://v.douyin.com/a-b_cD/ 2@4.com :4pm", signal,
  );
  expect(target).toMatchObject({
    platform: "douyin", poiId: "7234567891234567891", appUrl: "snssdk1128://poi/detail?id=7234567891234567891",
    targetType: "store", storeName: "测试餐厅·总店", webUrl: douyin,
  });
  expect(inspect.mock.calls[1][0].href).toBe(douyin);
  expect(reviewTargetIssue(target)).toBeNull();
  for (const url of [meituan, dianping, douyin]) {
    const bare = await resolveReviewTarget(url, signal);
    expect(bare.storeName).toBeUndefined();
    expect(bare.storeAddress).toBeUndefined();
    expect(bare.webUrl).toBe(url);
  }
});

it("多链接、仿冒域、用户资料、非餐饮美团和歧义参数在联网前拒绝", async (): Promise<void> => {
  const inspect = vi.spyOn(links, "inspectReviewLink").mockResolvedValue(undefined);
  for (const url of [
    "无链接", dianping + " " + douyin, "https://m.dianping.com.example/shop/123", "https://127.0.0.1/shop/123",
    "https://user@dpurl.cn/abc", "https://dpurl.cn:123/abc", "http://v.douyin.com/a", "https://v.douyin.com/abc/d",
    "https://www.dianping.com/member/123", douyin + "&poi_id=123", meituan.replace("meishi", "hotel"),
    meituan.replace("imeituan", "javascript"), meituan.replace("poiIdEncrypt", "other"),
  ]) await expect(resolveReviewTarget(url, signal)).rejects.toMatchObject({ status: 422 });
  expect(inspect).not.toHaveBeenCalled();
});

it("短链失效、跨平台、降级及内网跳转都不触发第二次请求", async (): Promise<void> => {
  const inspect = vi.spyOn(links, "inspectReviewLink").mockResolvedValue(undefined);
  for (const location of [
    undefined, meituan, "https://v.douyin.com/loop", "https://www.douyin.com/user/123",
    douyin.replace("https:", "http:"), "https://169.254.169.254/", "https://[::1]/",
  ]) {
    inspect.mockClear().mockResolvedValueOnce(location);
    await expect(resolveReviewTarget("https://v.douyin.com/short/", signal)).rejects.toMatchObject({ status: 422 });
    expect(inspect).toHaveBeenCalledTimes(1);
  }
});

it("白名单主机解析到本机、私网或链路本地地址时终止连接，取消请求不再等待", async (): Promise<void> => {
  for (localAddress of ["127.0.0.1", "10.8.1.1", "192.168.0.1", "172.31.1.2", "169.254.169.254", "100.64.0.1"]) {
    await expect(resolveReviewTarget(dianping, signal)).rejects.toMatchObject({ status: 502 });
  }
  await expect(resolveReviewTarget(dianping, AbortSignal.abort())).rejects.toMatchObject({ status: 504 });
});

it("仅同源且拥有门店的经营者可以预览，解析不会改变已保存的配置", async (): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "review-target-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "owner");
  const inspect = vi.spyOn(links, "inspectReviewLink").mockResolvedValue(undefined);
  try {
    const shop = createShop("owner", { name: "自营门店", category: "restaurant" });
    const other = createShop("other", { name: "其他门店", category: "restaurant" });
    const origin = "http://127.0.0.1:3189";
    const registration = await authenticate(new Request(origin + "/api/auth/register", {
      method: "POST", headers: { origin, host: "127.0.0.1:3189", "x-plaza-local-peer": "1", "content-type": "application/json" },
      body: JSON.stringify({ username: "Merchant", password: "sample-login-12345", displayName: "经营者" }),
    }), { params: Promise.resolve({ action: "register" }) });
    expect(registration.status).toBe(201);
    const cookie = registration.headers.get("set-cookie")?.split(";")[0] ?? "";
    /** 构造不同用户、来源与门店归属的真实路由请求。 */
    const post = (id: string, token = cookie, site = origin, text = dianping): Promise<Response> =>
      POST(new Request(origin + "/api/merchant/shops/" + id + "/review-targets/resolve", {
        method: "POST", headers: { origin: site, cookie: token }, body: JSON.stringify({ text }),
      }), { params: Promise.resolve({ id }) });
    const id = shop.merchant.id;
    expect((await post(id, "")).status).toBe(401);
    expect((await post(other.merchant.id)).status).toBe(404);
    expect((await post(id, cookie, "https://outside.test")).status).toBe(403);
    expect((await post(id, cookie, origin, "x".repeat(8193))).status).toBe(422);
    expect(inspect).not.toHaveBeenCalled();
    const result = await post(id);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(await result.json()).toMatchObject({ target: { platform: "dianping", webUrl: dianping } });
    expect(getShop(id)).toEqual(shop);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
