// @vitest-environment node
/** 跨设备 Demo 经营范围、旧数据兼容及范围外记录的回归验证。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as list, POST as register } from "@/app/api/merchant/shops/route";
import { GET as detail, PUT as update } from "@/app/api/merchant/shops/[id]/route";
import { createShop, listOwnedShops } from "@/server/shops/store";
import type { ShopConfig } from "@/domain/shops";
import { resolveMerchantContext } from "./merchant-context";

let directory: string;
const owner = "existing-demo-data-owner";
const endpoint = "http://demo.test/api/merchant/shops";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "merchant-context-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("无凭据和不同旧凭据访问相同经营范围，不创建浏览器经营者", async () => {
  const existing = createShop(owner, { name: "已有演示门店", category: "restaurant" });
  const outside = createShop("outside-demo", { name: "范围外门店", category: "hotel" });
  const contexts = [
    new Request(endpoint),
    new Request(endpoint, { headers: { cookie: "shop_manager=" + "a".repeat(64) } }),
    new Request(endpoint + "?owner=outside-demo", {
      headers: { cookie: "shop_manager=" + "b".repeat(64), "X-Merchant-Owner": "outside-demo" },
    }),
  ];
  for (const request of contexts) {
    expect(resolveMerchantContext(request)).toEqual({ owner, mode: "demo" });
    const response = await list(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.json()).toMatchObject({ shops: [{ merchant: { id: existing.merchant.id } }] });
  }
  expect((await detail(contexts[0], { params: Promise.resolve({ id: outside.merchant.id }) })).status).toBe(404);
  expect(listOwnedShops(owner)).toHaveLength(1);
});

it("一台设备新建和保存配置后，另一台无 Cookie 的设备读取同一门店和版本", async () => {
  const first = await register(new Request(endpoint, {
    method: "POST", headers: { origin: "http://demo.test" },
    body: JSON.stringify({ name: "跨设备门店", category: "restaurant" }),
  }));
  expect(first.status).toBe(201);
  const shop = (await first.json() as { shop: ShopConfig }).shop;
  const context = { params: Promise.resolve({ id: shop.merchant.id }) };
  const saved = await update(new Request(endpoint + "/" + shop.merchant.id, {
    method: "PUT", headers: { origin: "http://demo.test", cookie: "shop_manager=" + "c".repeat(64) },
    body: JSON.stringify({ ...shop, merchant: { ...shop.merchant, name: "第二台设备保存的名称" } }),
  }), context);
  expect(saved.status).toBe(200);
  const expected = (await saved.json() as { shop: ShopConfig }).shop;
  const second = await detail(new Request(endpoint + "/" + shop.merchant.id), context);
  expect(await second.json()).toMatchObject({ shop: {
    version: expected.version, merchant: { id: shop.merchant.id, name: "第二台设备保存的名称" },
  } });
});

it("未配置旧归属的新安装使用稳定 Demo 范围，不随请求变化", () => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", "");
  const first = resolveMerchantContext();
  const second = resolveMerchantContext(new Headers({ cookie: "shop_manager=" + "d".repeat(64) }));
  expect(first).toEqual({ owner: "demo-merchant", mode: "demo" });
  expect(second).toEqual(first);
});
