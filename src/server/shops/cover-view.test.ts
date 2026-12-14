import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { coverViewSchema, publicShop, shopPhotoSchema, type ShopPhoto } from "@/domain/shops";
import { insertPhotoFile } from "./photo-files";
import { createShop, getShop, saveShop, withShopDb } from "./store";

const crop = { fit: "cover", x: 0, y: 1, zoom: 3 } as const;
const photo: ShopPhoto = { id: "photo_a", visible: true, cover: true, category: "exterior", itemId: null,
  caption: "", takenOn: "", uploadedAt: "2026-01-01T12:00:00Z" };

it("校验完整展示与铺满参数，拒绝越界、未知字段和项目照片取景", () => {
  expect(shopPhotoSchema.parse(photo).coverView).toBeUndefined();
  expect(coverViewSchema.parse(crop)).toEqual(crop);
  expect(coverViewSchema.parse({ fit: "contain" })).toEqual({ fit: "contain" });
  for (const bad of [{ ...crop, zoom: .99 }, { ...crop, x: -.1 }, { ...crop, y: 1.01 },
    { ...crop, zoom: 3.1 }, { ...crop, x: null }, { ...crop, extra: true }, { fit: "cover" }, { fit: "contain", zoom: 1 }]) {
    expect(coverViewSchema.safeParse(bad).success).toBe(false);
  }
  expect(shopPhotoSchema.safeParse({ ...photo, cover: false, category: "item", itemId: "dish", coverView: crop }).success).toBe(false);
});

it("按门店和照片 ID 保存取景，换图及旧客户端保存不串图，完整展示可覆盖旧取景", () => {
  const root = mkdtempSync(join(tmpdir(), "shop-cover-"));
  vi.stubEnv("SHOP_DATA_DIR", root);
  try {
    const shop = createShop("one", { name: "测试小馆", category: "restaurant" });
    const other = createShop("two", { name: "测试小馆二", category: "restaurant" });
    const id = shop.merchant.id;
    const second = { ...photo, id: "photo_b", cover: false };
    withShopDb(db => {
      for (const entry of [photo, second]) insertPhotoFile(db, id, entry.id, 100, entry.uploadedAt);
    });
    const first = saveShop("one", id, { ...shop, status: "active", photos: [{ ...photo, coverView: crop }, second] });
    expect(getShop(id)?.photos[0].coverView).toEqual(crop);
    expect(() => saveShop("two", other.merchant.id, { ...other, photos: first.photos })).toThrow(/不属于/);
    expect(() => saveShop("one", id, { ...shop, photos: [photo] })).toThrow(/重新载入/);
    const switched = saveShop("one", id, { ...first, photos: [{ ...second, cover: true }, { ...photo, cover: false, visible: false }] });
    expect(publicShop(switched).photos).toEqual([{ ...second, cover: true }]);
    expect(switched.photos[1].coverView).toEqual(crop);
    const reset = saveShop("one", id, { ...switched, photos: [{ ...photo, coverView: { fit: "contain" } }] });
    expect(reset.photos[0].coverView).toEqual({ fit: "contain" });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
