/** 为测试中新登记的门店设置餐饮评价内容。该配置不参与正式数据库初始化。 */
import { A1_DEMO_DATA } from "../../src/config/demo-data";
import type { ShopConfig } from "../../src/domain/shops";

export function configureRestaurant(shop: ShopConfig): ShopConfig {
  const sample = A1_DEMO_DATA.merchants.find(entry => entry.category === "restaurant")!;
  const items = A1_DEMO_DATA.items.filter(item => item.merchantId === sample.id)
    .map(item => ({ ...item, merchantId: shop.merchant.id }));
  const facts = A1_DEMO_DATA.tagOptions.flatMap(option => {
    const definition = A1_DEMO_DATA.tags.find(tag => tag.id === option.tagId);
    return definition && definition.category === sample.category && (!option.itemId || items.some(item => item.id === option.itemId))
      ? [{ id: definition.id, dimension: definition.canonicalLabel, label: option.label, itemId: option.itemId, enabled: true }] : [];
  });
  return { ...shop, status: "active", enabledApps: ["a1"], items, facts,
    merchant: { ...shop.merchant, reviewTargets: sample.reviewTargets },
    cards: shop.cards.map(card => ({ ...card, pointLabel: "临窗桌台" })) };
}
