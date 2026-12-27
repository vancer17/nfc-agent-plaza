// @vitest-environment node
/** 域名配置应统一影响复制链接、二维码和页面分享信息。 */
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost:3000" }) }));
import { customerOrigin, customerPageMetadata } from "./customer-site";

afterEach(() => vi.unstubAllEnvs());

describe("customer public origin", () => {
  it("明确配置优先于后台地址，规范化末尾斜线", () => {
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "https://stores.example.com/");
    expect(customerOrigin(new Request("http://localhost:3000/api", { headers: { host: "127.0.0.1:3000" } })))
      .toBe("https://stores.example.com");
  });
  it("未配置时保留局域网请求Host和代理HTTPS", () => {
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "");
    expect(customerOrigin(new Request("http://localhost:3000/api", { headers: { host: "192.168.1.16:3000" } })))
      .toBe("http://192.168.1.16:3000");
    expect(customerOrigin(new Request("http://127.0.0.1/api", { headers: { host: "store.example.com", "x-forwarded-proto": "https" } })))
      .toBe("https://store.example.com");
  });
  it("拒绝不能作为站点origin的配置，避免复制出错误链接", () => {
    for (const value of ["javascript:alert(1)", "https://user:pass@example.com", "https://example.com/s/demo", "https://example.com/?preview=1"]) {
      vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", value);
      expect(() => customerOrigin(new Request("http://localhost"))).toThrow();
    }
  });
  it("草稿与暂停状态不向metadata泄露店名或照片", async () => {
    for (const status of ["draft", "paused"] as const) {
      const data = await customerPageMetadata({ status, merchant: {
        id: "private", name: "不可公开的店名", category: "restaurant", categoryLabel: "餐饮",
        description: "私有介绍", address: "", businessHours: "", reviewTargets: [],
      }, photos: [] }, "/s/private", "门店首页");
      expect(JSON.stringify(data)).not.toContain("不可公开");
      expect(data.robots).toEqual({ index: false, follow: false });
    }
  });
  it("已公开门店使用相同站点生成canonical和公开封面地址", async () => {
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "https://stores.example.com");
    const data = await customerPageMetadata({ status: "active", merchant: {
      id: "shop-1", name: "清禾", category: "restaurant", categoryLabel: "餐饮",
      description: "门店介绍", address: "", businessHours: "", reviewTargets: [],
    }, photos: [
      { id: "private-photo", itemId: null, category: "exterior", caption: "", takenOn: "", uploadedAt: "2026-12-13T00:00:00Z", visible: false, cover: false },
      { id: "public-photo", itemId: null, category: "exterior", caption: "", takenOn: "", uploadedAt: "2026-12-13T00:00:00Z", visible: true, cover: true },
    ] }, "/s/shop-1", "门店首页");
    expect(data.alternates?.canonical).toBe("https://stores.example.com/s/shop-1");
    expect(JSON.stringify(data.openGraph)).toContain("https://stores.example.com/api/shop-photos/shop-1/public-photo");
    expect(JSON.stringify(data)).not.toContain("private-photo");
  });
});

/** 与门店目录使用相同的回退策略，不能误把项目主图用作分享图。 */
it("未指定分享封面时优先选择公开外观图，忽略私有图和项目图", async (): Promise<void> => {
  vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "https://stores.example.com");
  const shared = { caption: "", takenOn: "", uploadedAt: "2026-12-13T00:00:00Z", visible: true, cover: false };
  const data = await customerPageMetadata({ status: "active", merchant: {
    id: "shop", name: "测试", category: "other", categoryLabel: "其他",
    description: "", address: "", businessHours: "", reviewTargets: [],
  }, photos: [
    { ...shared, id: "item-main", itemId: "room", category: "item" },
    { ...shared, id: "hall", itemId: null, category: "interior" },
    { ...shared, id: "private", itemId: null, category: "exterior", visible: false },
    { ...shared, id: "facade", itemId: null, category: "exterior" },
  ] }, "/s/shop", "门店首页");
  expect(data.openGraph).toMatchObject({ images: [{ url: "https://stores.example.com/api/shop-photos/shop/facade" }] });
});
