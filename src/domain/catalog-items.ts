/** 评价项目类型展示规则。内部稳定标识与顾客、经营者看到的行业化名称分离。 */
import { CATALOG_ITEM_TYPE, type CatalogItem, type CatalogItemType } from "./a1/schema";

/** 新界面使用的通用类型；旧餐饮与房间标识只作为历史输入。 */
export type CatalogItemDisplayType = Exclude<
  CatalogItemType,
  typeof CATALOG_ITEM_TYPE.LEGACY_DISH | typeof CATALOG_ITEM_TYPE.LEGACY_ROOM
>;

/** 新门店可选择的中性项目类型，不包含仅供旧数据兼容的标识。 */
export const CATALOG_ITEM_TYPE_OPTIONS = [
  { value: CATALOG_ITEM_TYPE.PRODUCT, label: "商品" },
  { value: CATALOG_ITEM_TYPE.SPACE, label: "空间" },
  { value: CATALOG_ITEM_TYPE.PACKAGE, label: "组合项目" },
  { value: CATALOG_ITEM_TYPE.SERVICE, label: "服务" },
  { value: CATALOG_ITEM_TYPE.SEAT, label: "座位" },
  { value: CATALOG_ITEM_TYPE.CUSTOM, label: "其他" },
] as const satisfies ReadonlyArray<{ value: CatalogItemType; label: string }>;

const DEFAULT_LABELS: Record<CatalogItemType, string> = {
  product: "商品",
  space: "空间",
  package: "组合项目",
  service: "服务",
  seat: "座位",
  custom: "其他",
  dish: "商品",
  room: "空间",
};

/** 将旧餐饮、房间标识归并到通用类型，避免旧门店记录改变展示分类。 */
export function normalizedCatalogItemType(type: CatalogItem["type"]): CatalogItemDisplayType {
  if (type === CATALOG_ITEM_TYPE.LEGACY_DISH) return CATALOG_ITEM_TYPE.PRODUCT;
  if (type === CATALOG_ITEM_TYPE.LEGACY_ROOM) return CATALOG_ITEM_TYPE.SPACE;
  return type;
}

/** 返回项目展示类型；商户自定义名称优先于通用默认名称。 */
export function catalogItemTypeLabel(
  item: Pick<CatalogItem, "type" | "typeLabel">,
): string {
  const custom = item.typeLabel?.trim();
  if (custom) return custom;
  return DEFAULT_LABELS[normalizedCatalogItemType(item.type)];
}
