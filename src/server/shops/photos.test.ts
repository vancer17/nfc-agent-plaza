// @vitest-environment node
/** 实际解码文件并核验跨设备公开与私有访问边界、版本回滚及移除后的直链。 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { POST as upload } from "@/app/api/merchant/shops/[id]/photos/route";
import { GET as preview } from "@/app/api/merchant/shops/[id]/photos/[photoId]/route";
import { GET as publicPhoto } from "@/app/api/shop-photos/[id]/[photoId]/route";
import type { ShopPhoto } from "@/domain/shops";
import { createShop, saveShop, withShopDb } from "./store";
import { shopIdentity } from "./http";
import { expireUnlinkedPhotos } from "./photo-files";
import { reviewReady } from "../../../test/fixtures/review";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

beforeAll(() => {
  vi.stubGlobal("localStorage", { clear() {} });
  vi.stubGlobal("sessionStorage", { clear() {} });
});
afterAll(() => vi.unstubAllGlobals());

const available = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"], { stdio: "ignore" }).status === 0);
const root = "http://localhost";
const req = (cookie = "") => new Request(root, { headers: cookie ? { cookie } : {} });

/** 保留真实的文件签名与 multipart，避免仅测试浏览器声称的文件类型。 */
function imageRequest(bytes: Buffer, cookie: string) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], "upload.jpg", { type: "image/jpeg" }));
  return new Request(root, { method: "POST", headers: { cookie }, body: form });
}

it.runIf(available)("未保存和仅后台可见的照片不公开；共享链接仅在有效的本店配置中可读", async () => {
  const temp = mkdtempSync(join(tmpdir(), "shop-photo-test-"));
  vi.stubEnv("SHOP_DATA_DIR", join(temp, "database"));
  vi.stubEnv("DEMO_MERCHANT_OWNER", "demo-photo-owner");
  try {
    const manager = shopIdentity(req());
    const other = { owner: "outside-demo" };
    const cookie = "shop_manager=" + "a".repeat(64);
    const secondCookie = "shop_manager=" + "b".repeat(64);
    const shop = createShop(manager.owner, { name: "清禾", category: "restaurant" });
    const second = createShop(other.owner, { name: "街角", category: "restaurant" });
    const id = shop.merchant.id;
    const point = { params: Promise.resolve({ id }) };
    const raw = join(temp, "phone.png");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=800x600", "-frames:v", "1", "-threads", "1", raw]);
    const source = readFileSync(raw);
    vi.stubEnv("DEMO_MERCHANT_OWNER", other.owner);
    expect((await upload(imageRequest(source, secondCookie), point)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", manager.owner);
    expect((await upload(imageRequest(Buffer.from("not a photo"), cookie), point)).status).toBe(415);
    const response = await upload(imageRequest(source, cookie), point);
    expect(response.status, await response.clone().text()).toBe(201);
    const { photo } = await response.json() as { photo: ShopPhoto };
    expect(photo.visible).toBe(false);
    const context = { params: Promise.resolve({ id, photoId: photo.id }) };
    const thumb = new Request(root + "?size=thumb");
    expect((await publicPhoto(thumb, context)).status).toBe(404);
    expect((await preview(req(secondCookie), context)).status).toBe(200);
    expect((await preview(req(), context)).status).toBe(200);
    vi.stubEnv("DEMO_MERCHANT_OWNER", other.owner);
    expect((await preview(req(cookie), context)).status).toBe(404);
    vi.stubEnv("DEMO_MERCHANT_OWNER", manager.owner);
    expect((await preview(req(cookie), context)).status).toBe(200);
    expect(() => saveShop(other.owner, second.merchant.id, { ...second, photos: [photo] })).toThrow(/不属于/);

    let config = saveShop(manager.owner, id, { ...shop, photos: [photo] });
    expect((await publicPhoto(thumb, context)).status).toBe(404);
    config = saveShop(manager.owner, id, reviewReady({ ...config, status: "active", enabledApps: ["a1"], photos: [{ ...photo, visible: false, category: "kitchen" }] }));
    expect((await publicPhoto(thumb, context)).status).toBe(404);
    config = saveShop(manager.owner, id, { ...config, photos: [{ ...photo, visible: true, cover: true }] });
    const publicThumb = await publicPhoto(thumb, context);
    const publicDetail = await publicPhoto(req(), context);
    expect(publicThumb.status).toBe(200);
    expect(publicThumb.headers.get("content-type")).toBe("image/webp");
    expect(publicThumb.headers.get("cache-control")).toContain("no-store");
    expect(Buffer.from(await publicThumb.arrayBuffer()).toString("ascii", 8, 12)).toBe("WEBP");
    expect(Number(publicThumb.headers.get("content-length"))).toBeLessThan(Number(publicDetail.headers.get("content-length")));
    expect((await publicPhoto(thumb, { params: Promise.resolve({ id: second.merchant.id, photoId: photo.id }) })).status).toBe(404);
    expect(() => saveShop(manager.owner, id, { ...shop, photos: [] })).toThrow(/重新载入/);
    expect((await publicPhoto(thumb, context)).status).toBe(200);
    config = saveShop(manager.owner, id, { ...config, enabledApps: ["a2"] });
    expect((await publicPhoto(thumb, context)).status).toBe(200);
    config = saveShop(manager.owner, id, { ...config, enabledApps: [] });
    expect((await publicPhoto(thumb, context)).status).toBe(200);
    expect((await preview(req(cookie), context)).status).toBe(200);
    config = saveShop(manager.owner, id, { ...config, status: "paused", enabledApps: ["a1"] });
    expect((await publicPhoto(thumb, context)).status).toBe(404);
    saveShop(manager.owner, id, { ...config, status: "active", photos: [] });
    expect((await publicPhoto(thumb, context)).status).toBe(404);
    withShopDb((db) => {
      db.prepare("UPDATE shop_photo_files SET unlinked_at=0 WHERE id=?").run(photo.id);
      expect(expireUnlinkedPhotos(db, id)).toEqual([photo.id]);
    });
  } finally { vi.unstubAllEnvs(); rmSync(temp, { force: true, recursive: true }); }
}, 30_000);
