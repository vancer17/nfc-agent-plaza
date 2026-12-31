// @vitest-environment node
/** 域名配置应统一影响复制链接、二维码和页面分享信息。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { headers } from "next/headers";
vi.mock("next/headers", /** 让元数据测试使用与分享接口相同的入口。 */ () => ({ headers: vi.fn() }));
import { customerOrigin, customerPageMetadata } from "./customer-site";

afterEach(/** 清除入口配置和本轮请求头。 */ (): void => {
  vi.unstubAllEnvs();
  vi.mocked(headers).mockReset();
});

describe("customer public origin", () => {
  it("仅固定域名时忽略后台地址，规范化末尾斜线", /** 已有域名部署不依赖网关。 */ async (): Promise<void> => {
    vi.stubEnv("CUSTOMER_ORIGIN_FILE", "");
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "https://stores.example.com/");
    expect(await customerOrigin(new Request("http://localhost:3000/api", { headers: { host: "127.0.0.1:3000" } })))
      .toBe("https://stores.example.com");
  });
  it("未配置时采用代理的实际主机和端口", /** 标准端口不继承后端端口，显式非标准端口应保留。 */ async (): Promise<void> => {
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "");
    expect(await customerOrigin(new Request("http://localhost:3000/api", { headers: { host: "192.168.1.16:3000" } })))
      .toBe("http://192.168.1.16:3000");
    for (const host of ["store.example.com", "localhost", "192.168.1.16", "192.168.1.16:8443"]) {
      expect(await customerOrigin(new Request("http://127.0.0.1:3189/api", {
        headers: { host, "x-forwarded-proto": "https" },
      }))).toBe("https://" + host);
    }
  });
  it("拒绝不能作为站点origin的配置，避免复制出错误链接", /** 错误配置不能退回管理页。 */ async (): Promise<void> => {
    for (const value of ["javascript:alert(1)", "https://user:pass@example.com", "https://example.com/s/demo", "https://example.com/?preview=1"]) {
      vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", value);
      expect(await customerOrigin(new Request("http://localhost"))).toBeNull();
    }
  });
  it("运行期间重新读取网关地址，缺失、损坏或非私网时不分享后台地址",
    /** 真实文件依次模拟首次启动、地址切换和网关下线。 */
    async (): Promise<void> => {
      const dir = await mkdtemp(join(tmpdir(), "customer-origin-"));
      const file = join(dir, "origin");
      const request = new Request("http://localhost:3189/api");
      vi.stubEnv("CUSTOMER_ORIGIN_FILE", file);
      vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "");
      try {
        expect(await customerOrigin(request)).toBeNull();
        for (const address of ["http://192.168.0.101", "https://10.23.1.1", "http://172.22.0.2"]) {
          await writeFile(file, address + "\n");
          expect(await customerOrigin(request)).toBe(address);
        }
        for (const invalid of ["", "http://localhost", "http://127.0.0.1", "http://172.32.0.1", "https://example.com",
          "http://10.1.1.256", "http://10.1.1.1:3189", "http://10.1.1.1/path", "http://10.1.1.1\nhttp://10.1.1.2"]) {
          await writeFile(file, invalid);
          expect(await customerOrigin(request)).toBeNull();
        }
        const metadata = await customerPageMetadata({ status: "active", merchant: {
          id: "shop", name: "测试", category: "other", categoryLabel: "其他",
          description: "", address: "", businessHours: "", reviewTargets: [],
        }, photos: [] }, "/s/shop", "门店首页");
        expect(metadata.title).toBe("测试 · 门店首页");
        expect(metadata.alternates).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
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

it("双入口按实际站点生成链接、canonical 和分享封面，只允许网关确认的地址",
  /** 模拟同一 Web 进程收到由域名、局域网和本机管理端转来的请求。 */
  async (): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), "customer-gateway-"));
    const file = join(root, "origin");
    const domain = "https://store.example";
    const ip = "192.168.10.84";
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", domain + "/");
    vi.stubEnv("CUSTOMER_ORIGIN_FILE", file);
    /** 外部来源头不能覆盖经代理规范化的 Host。 */
    const request = (host: string): Request => new Request("http://127.0.0.1:3189/share", {
      headers: { host, "x-forwarded-host": "other.example", "x-forwarded-proto": "https", "x-forwarded-port": "8443" },
    });
    try {
      expect(await customerOrigin(request("STORE.EXAMPLE"))).toBe(domain);
      expect(await customerOrigin(request("127.0.0.1:3189"))).toBe(domain);
      await writeFile(file, "https://" + ip + ":8443\n");
      for (const [host, expected] of [
        ["store.example", domain], ["store.example:443", domain],
        [ip + ":8443", "https://" + ip + ":8443"],
        ["127.0.0.1:3189", domain], ["127.0.0.1:13189", domain], ["localhost:13189", domain],
      ]) {
        expect(await customerOrigin(request(host))).toBe(expected);
        vi.mocked(headers).mockResolvedValue(request(host).headers);
        const metadata = await customerPageMetadata({ status: "active", merchant: {
          id: "shop", name: "门店", category: "other", categoryLabel: "其他",
          description: "", address: "", businessHours: "", reviewTargets: [],
        }, photos: [{ id: "photo", itemId: null, category: "exterior", caption: "",
          takenOn: "", uploadedAt: "2026-12-13T00:00:00Z", visible: true, cover: true }] }, "/s/shop", "门店首页");
        expect(metadata.alternates?.canonical).toBe(expected + "/s/shop");
        expect(metadata.openGraph).toMatchObject({ url: expected + "/s/shop",
          images: [{ url: expected + "/api/shop-photos/shop/photo" }] });
      }
      for (const host of ["other.example", "store.example.attacker.test", "store.example:8443", "192.168.10.85",
        ip, ip + ":80", ip + ":3189", ip + ":443", ip + ":8443@evil.test", "127.0.0.1:4444", "store.example, " + ip]) {
        expect(await customerOrigin(request(host))).toBeNull();
      }
      await writeFile(file, "https://10.0.0.55:8443\n");
      expect(await customerOrigin(request(ip + ":8443"))).toBeNull();
      expect(await customerOrigin(request("10.0.0.55:8443"))).toBe("https://10.0.0.55:8443");
      for (const invalid of ["http://10.0.0.55:8443", "https://10.0.0.55:3189", "https://8.8.8.8:8443",
        "https://127.0.0.1:8443", "https://public.example:8443"]) {
        await writeFile(file, invalid);
        expect(await customerOrigin(request(new URL(invalid).host))).toBeNull();
      }
      expect(await customerOrigin(request("127.0.0.1:3189"))).toBe(domain);
      expect(await customerOrigin(request("store.example"))).toBe(domain);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
