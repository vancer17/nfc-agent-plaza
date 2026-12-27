/** 在真实门店配置与照片索引上验证取景、主图及兼容旧客户端的保存规则。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { coverViewSchema, publicShop, selectItemCover, shopPhotoSchema, type ShopConfig, type ShopPhoto } from "@/domain/shops";
import { insertPhotoFile } from "./photo-files";
import { createShop, getShop, listPublicShops, saveShop, withShopDb } from "./store";
import { getA2ShopPhotos } from "./a2-photos";

const crop = { fit: "cover", x: 0, y: 1, zoom: 3 } as const;
const photo: ShopPhoto = { id: "photo_a", visible: true, cover: true, category: "exterior", itemId: null,
  caption: "", takenOn: "", uploadedAt: "2026-01-01T12:00:00Z" };

let root: string;
/** 每个用例使用独立的 SQLite 数据库。 */
beforeEach((): void => {
  root = mkdtempSync(join(tmpdir(), "shop-cover-"));
  vi.stubEnv("SHOP_DATA_DIR", root);
});
/** 清理本次测试的照片登记和独立配置。 */
afterEach((): void => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** 门店照片与项目照片共用同一套有限取景参数。 */
it("允许门店及项目照片取景，拒绝越界与未知字段", (): void => {
  expect(shopPhotoSchema.parse(photo).coverView).toBeUndefined();
  expect(coverViewSchema.parse(crop)).toEqual(crop);
  expect(coverViewSchema.parse({ fit: "contain" })).toEqual({ fit: "contain" });
  for (const bad of [{ ...crop, zoom: .99 }, { ...crop, x: -.1 }, { ...crop, y: 1.01 },
    { ...crop, zoom: 3.1 }, { ...crop, x: null }, { ...crop, extra: true }, { fit: "cover" }, { fit: "contain", zoom: 1 }]) {
    expect(coverViewSchema.safeParse(bad).success).toBe(false);
  }
  const itemPhoto = { ...photo, cover: false, category: "item", itemId: "dish" };
  expect(shopPhotoSchema.parse({ ...itemPhoto, coverView: crop }).coverView).toEqual(crop);
  expect(shopPhotoSchema.safeParse({ ...itemPhoto, coverView: { ...crop, zoom: 4 } }).success).toBe(false);
});

/** 验证门店封面取景按照片保存。 */
it("按门店和照片 ID 保存取景，换图及旧客户端保存不串图，完整展示可覆盖旧取景", (): void => {
  const shop = createShop("one", { name: "测试小馆", category: "restaurant" });
  const other = createShop("two", { name: "测试小馆二", category: "restaurant" });
  const id = shop.merchant.id;
  const second = { ...photo, id: "photo_b", cover: false };
  withShopDb(/** 只给第一家门店登记实有文件。 */ (db: DatabaseSync): void => {
    for (const entry of [photo, second]) insertPhotoFile(db, id, entry.id, 100, entry.uploadedAt);
  });
  const first = saveShop("one", id, { ...shop, status: "active", photos: [{ ...photo, coverView: crop }, second] });
  expect(getShop(id)?.photos[0].coverView).toEqual(crop);
  expect(/** 禁止跨店使用照片。 */ () => saveShop("two", other.merchant.id, { ...other, photos: first.photos })).toThrow(/不属于/);
  expect(/** 拒绝过期版本。 */ () => saveShop("one", id, { ...shop, photos: [photo] })).toThrow(/重新载入/);
  const switched = saveShop("one", id, { ...first, photos: [{ ...second, cover: true }, { ...photo, cover: false, visible: false }] });
  expect(publicShop(switched).photos).toEqual([{ ...second, cover: true }]);
  expect(switched.photos[1].coverView).toEqual(crop);
  const reset = saveShop("one", id, { ...switched, photos: [{ ...photo, coverView: { fit: "contain" } }] });
  expect(reset.photos[0].coverView).toEqual({ fit: "contain" });
});

const first: ShopPhoto = { ...photo, category: "item", itemId: "room", cover: false, a2Enabled: true };
const main: ShopPhoto = { ...first, id: "photo_main", a2Enabled: false, coverView: crop };
const hidden: ShopPhoto = { ...first, id: "photo_private", visible: false };
const other: ShopPhoto = { ...first, id: "photo_other", itemId: "seat" };
const door: ShopPhoto = { ...photo, id: "photo_door" };

/** 准备两个项目和分别授权的照片，并在真实文件表登记归属。 */
function prepare(): ShopConfig {
  const shop = createShop("owner", { name: "工作室", category: "other" });
  const merchantId = shop.merchant.id;
  const photos = [first, door, hidden, main, other];
  withShopDb(/** 用与真实上传相同的数据库登记逻辑。 */ (db: DatabaseSync): void => {
    for (const entry of photos) insertPhotoFile(db, merchantId, entry.id, 100, entry.uploadedAt);
  });
  return saveShop("owner", merchantId, { ...shop, status: "active", enabledApps: ["a2"], photos, items: [
    { id: "room", merchantId, name: "工作间", description: "", type: "space", mainPhotoId: main.id },
    { id: "seat", merchantId, name: "临窗座位", description: "", type: "seat", mainPhotoId: other.id },
  ] });
}

/** 获得的是保存后的配置，省略主图与明确取消具有不同含义。 */
it("旧客户端保存时按项目和照片编号保留指定图与取景，显式取消后恢复自动选图", (): void => {
  const saved = prepare();
  const id = saved.merchant.id;
  const oldItem = { ...saved.items[0] };
  const oldPhoto = { ...main };
  delete oldItem.mainPhotoId;
  delete oldPhoto.coverView;
  const legacy = saveShop("owner", id, { ...saved, items: [saved.items[1], oldItem], photos: [first, door, hidden, other, oldPhoto] });
  expect(legacy.items[1].mainPhotoId).toBe(main.id);
  expect(selectItemCover(legacy.photos, legacy.items[1])).toEqual(main);
  expect(legacy.photos[0].coverView).toBeUndefined();
  const reset = saveShop("owner", id, { ...legacy, items: [legacy.items[0], { ...legacy.items[1], mainPhotoId: null }],
    photos: [first, door, hidden, other, { ...main, coverView: { fit: "contain" } }] });
  expect(reset.items[1].mainPhotoId).toBeNull();
  expect(reset.items[0].mainPhotoId).toBe(other.id);
  expect(selectItemCover(reset.photos, reset.items[1])).toEqual(first);
  expect(getShop(id)?.photos[4].coverView).toEqual({ fit: "contain" });
});

/** 隐藏或移除当前主图后，公开目录、持久化数据和出片素材使用各自的可见性规则。 */
it("隐藏和删除主图均回退，原顺序与独立出片授权不受影响", (): void => {
  const saved = prepare();
  const id = saved.merchant.id;
  const card = saved.cards[0].cardId;
  expect(getA2ShopPhotos(card)).toEqual([first, hidden, other]);
  expect(listPublicShops("a2")[0].photos).toEqual([first, door, main, other]);
  const concealed = saveShop("owner", id, { ...saved, photos: [first, door, hidden, { ...main, visible: false }, other] });
  expect(concealed.items[0].mainPhotoId).toBeNull();
  expect(selectItemCover(concealed.photos, concealed.items[0])).toEqual(first);
  expect(concealed.photos[3].coverView).toEqual(crop);
  expect(getA2ShopPhotos(card)).toEqual([first, hidden, other]);
  expect(JSON.stringify(listPublicShops("a2"))).not.toContain(main.id);
  const restored = saveShop("owner", id, { ...concealed, photos: saved.photos });
  expect(selectItemCover(restored.photos, restored.items[0])).toEqual(first);
  const chosen = saveShop("owner", id, { ...restored, items: saved.items });
  const removed = saveShop("owner", id, { ...chosen, photos: [first, door, hidden, other] });
  expect(removed.items[0].mainPhotoId).toBeNull();
  expect(selectItemCover(removed.photos, removed.items[0])).toEqual(first);
  expect(getA2ShopPhotos(card)).toEqual([first, hidden, other]);
});

/** 拒绝伪造的主图选择，不影响已发布版本及照片归属。 */
it("主图不可指向不存在、私有、门店、其他项目或外店的照片", (): void => {
  const saved = prepare();
  const id = saved.merchant.id;
  for (const mainPhotoId of ["missing", hidden.id, door.id, other.id]) {
    expect(/** 仅替换项目的指定编号。 */ () => saveShop("owner", id, {
      ...saved, items: [{ ...saved.items[0], mainPhotoId }, saved.items[1]],
    })).toThrow(/项目主图/);
  }
  expect(/** 项目图不能冒用门店封面属性。 */ () => saveShop("owner", id, {
    ...saved, photos: [first, { ...door, cover: false }, hidden, { ...main, cover: true }, other],
  })).toThrow(/门店封面/);
  const outside = createShop("owner", { name: "第二家店", category: "other" });
  expect(/** 同一经营者名下其他门店同样没有该图的文件归属。 */ () => saveShop("owner", outside.merchant.id, {
    ...outside, items: [{ ...saved.items[0], merchantId: outside.merchant.id }], photos: [main],
  })).toThrow(/不属于/);
  expect(getShop(id)).toEqual(saved);
});
