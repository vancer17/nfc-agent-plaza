/** 验证项目主图、门店封面与顾客公开配置，选图不得改写原照片序列。 */
import { expect, it } from "vitest";
import { publicShop, selectItemCover, selectShopCover, type ShopConfig, type ShopPhoto } from "./shops";

const first: ShopPhoto = {
  id: "first", itemId: "room", caption: "", category: "item", visible: true, cover: false,
  takenOn: "", uploadedAt: "2026-01-01T12:00:00Z",
};
const hidden: ShopPhoto = { ...first, id: "private", visible: false, a2Enabled: true };
const second: ShopPhoto = { ...first, id: "second", coverView: { fit: "cover", x: .25, y: .5, zoom: 2 } };
const other: ShopPhoto = { ...first, id: "other", itemId: "desk" };
const interior: ShopPhoto = { ...first, id: "interior", category: "interior", itemId: null };
const exterior: ShopPhoto = { ...interior, id: "exterior", category: "exterior" };
const photos = Object.freeze([interior, hidden, other, first, second, exterior]);

/** 自动选择优先外观，门店封面不会落到项目或私有照片。 */
it("门店封面只考虑公开门店照片，指定图优先于外观与列表首图", (): void => {
  expect(selectShopCover(photos)).toBe(exterior);
  expect(selectShopCover([...photos, { ...interior, id: "cover", cover: true }])?.id).toBe("cover");
  expect(selectShopCover([first, interior, { ...exterior, visible: false, cover: true }])).toBe(interior);
  expect(selectShopCover([first, second, { ...exterior, visible: false }])).toBeUndefined();
});

/** 不同项目独立选图，兼容没有字段的旧项目与显式取消指定。 */
it("仅使用本项目的公开主图，不可用时按原顺序回退", (): void => {
  expect(selectItemCover(photos, { id: "room", mainPhotoId: "second" })).toBe(second);
  expect(selectItemCover(photos, { id: "room" })).toBe(first);
  for (const mainPhotoId of [null, "private", "other", "removed", "exterior"]) {
    expect(selectItemCover(photos, { id: "room", mainPhotoId })).toBe(first);
  }
  expect(selectItemCover([hidden, other], { id: "room" })).toBeUndefined();
  expect(selectItemCover(photos, { id: "desk" })).toBe(other);
});

/** 投影不能保留指向私有图的字段，也不能影响管理端原始信息。 */
it("顾客配置移除不可见主图编号，同时保留有效主图和取景", (): void => {
  const shop: ShopConfig = {
    merchant: { id: "shop", name: "测试店", category: "other", categoryLabel: "其他", description: "",
      address: "", businessHours: "", reviewTargets: [] },
    version: 1, status: "active", enabledApps: [], a2SamplePack: null, facts: [], cards: [],
    items: [{ id: "room", name: "包间", type: "space", description: "评价中的说明", merchantId: "shop", mainPhotoId: second.id,
      publicDescription: "接待中的介绍", price: { kind: "negotiable" } }],
    photos: [hidden, first, second],
  };
  const visible = publicShop(shop).items[0];
  expect(visible).toMatchObject({ mainPhotoId: second.id, description: "评价中的说明" });
  expect(visible).not.toHaveProperty("publicDescription");
  expect(visible).not.toHaveProperty("price");
  expect(shop.items[0]).toMatchObject({ publicDescription: "接待中的介绍", price: { kind: "negotiable" } });
  expect(publicShop(shop).photos).toEqual([first, second]);
  const paused = publicShop({ ...shop, status: "paused" });
  expect(paused.photos).toEqual([]);
  expect(paused.items[0].mainPhotoId).toBeNull();
  const invalid = publicShop({ ...shop, items: [{ ...shop.items[0], mainPhotoId: hidden.id }] });
  expect(JSON.stringify(invalid)).not.toContain(hidden.id);
  expect(selectItemCover(invalid.photos, invalid.items[0])).toBe(first);
  expect(shop.items[0].mainPhotoId).toBe(second.id);
});
