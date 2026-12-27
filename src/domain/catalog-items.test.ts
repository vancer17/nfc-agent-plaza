/** 评价项目类型兼容与展示测试：新类型通用化，旧存储标识仍可读取。 */
import { expect, it } from "vitest";
import { CatalogItemSchema } from "./a1/schema";
import { catalogItemTypeLabel, normalizedCatalogItemType } from "./catalog-items";

it("旧菜品和房间项目转换为通用商品与空间，商户自定义名称优先展示", () => {
  const dish = CatalogItemSchema.parse({ id: "a", merchantId: "m", name: "招牌面", description: "", type: "dish" });
  const room = CatalogItemSchema.parse({ id: "b", merchantId: "m", name: "包间", description: "", type: "room" });
  expect(normalizedCatalogItemType(dish.type)).toBe("product");
  expect(normalizedCatalogItemType(room.type)).toBe("space");
  expect(catalogItemTypeLabel(dish)).toBe("商品");
  expect(catalogItemTypeLabel({ ...dish, type: "service", typeLabel: "护理项目" })).toBe("护理项目");
});

it("未指定类型的新项目落入其他类型，不再根据门店行业猜测", () => {
  const item = CatalogItemSchema.parse({ id: "a", merchantId: "m", name: "自定义项目", description: "" });
  expect(item.type).toBe("custom");
  expect(catalogItemTypeLabel(item)).toBe("其他");
});
