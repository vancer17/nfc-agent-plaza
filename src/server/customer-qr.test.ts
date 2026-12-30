// @vitest-environment node
/** 使用真实门店与动态网关文件，验证线上和点位分享图跟随地址变化。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewReady } from "../../test/fixtures/review";
import { customerShareResponse } from "./customer-qr";
import { createShop, saveShop } from "./shops/store";

let root: string;
let file: string;
const base = "http://localhost:3189";

beforeEach(/** 每次验收使用独立的 SQLite 数据目录。 */ async (): Promise<void> => {
  root = await mkdtemp(join(tmpdir(), "customer-qr-"));
  file = join(root, "origin");
  vi.stubEnv("SHOP_DATA_DIR", root);
  vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "");
  vi.stubEnv("CUSTOMER_ORIGIN_FILE", file);
});

afterEach(/** 恢复配置并移除临时门店。 */ async (): Promise<void> => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it.each(["store", "card"])("%s 分享二维码按当前局域网地址更新，过期或伪造地址不能参与编码",
  /** 先拿分享链接再请求图片，模拟同一页面重开分享及两次 HTTP 请求之间换址。 */
  async (kind: string): Promise<void> => {
    const draft = createShop("owner", { name: "测试门店", category: "other" });
    const storeId = draft.merchant.id;
    const shop = saveShop("owner", storeId, reviewReady({ ...draft, status: "active", enabledApps: ["a1"] }));
    const cardId = shop.cards[0].cardId;
    const entry = kind === "store" ? { storeId } : { cardId: cardId.toLowerCase() };
    const home = kind === "store" ? "/s/" + storeId : "/t/" + cardId;
    const path = "/api/stores/" + (kind === "store" ? storeId : "entry/" + cardId);
    const qrPath = path + "/qr?app=a1";
    /** 通过同一地址打开面板，前端不需要自行拼接 IP。 */
    const share = (): Promise<Response> => customerShareResponse(new Request(base + path + "/share?app=a1"), entry, "share");
    /** 按分享接口返回的图片地址读取二维码。 */
    const qr = (url: string): Promise<Response> => customerShareResponse(new Request(base + url), entry, "qr");
    expect((await share()).status).toBe(503);
    const initial = "http://192.168.0.101";
    const current = "http://10.0.0.5";
    await writeFile(file, initial);
    const first = qrPath + "&origin=" + encodeURIComponent(initial);
    expect(await (await share()).json()).toEqual({ homeUrl: initial + home, url: initial + home + "/experience", qrUrl: first });
    const svg = await qr(first);
    expect(svg.headers.get("Content-Type")).toBe("image/svg+xml");
    await writeFile(file, current);
    const second = qrPath + "&origin=" + encodeURIComponent(current);
    expect(await (await share()).json()).toEqual({ homeUrl: current + home, url: current + home + "/experience", qrUrl: second });
    for (const stale of [first, second + "&origin=bad", qrPath + "&origin=https://example.org"]) {
      const error = await qr(stale);
      expect(error.status).toBe(409);
      expect(error.headers.get("Cache-Control")).toBe("no-store");
    }
    const updated = await qr(second);
    expect(updated.headers.get("Content-Type")).toBe("image/svg+xml");
    const image = await updated.text();
    expect(image).not.toBe(await svg.text());
    expect(await (await qr(qrPath)).text()).toBe(image);
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "https://store.example");
    expect(await (await share()).json()).toMatchObject({ qrUrl: qrPath });
    vi.stubEnv("CUSTOMER_PUBLIC_ORIGIN", "");
    vi.stubEnv("CUSTOMER_ORIGIN_FILE", "");
    expect(await (await share()).json()).toMatchObject({ qrUrl: qrPath, homeUrl: base + home });
    saveShop("owner", storeId, { ...shop, status: "paused" });
    expect((await qr(qrPath)).status).toBe(404);
  },
);
