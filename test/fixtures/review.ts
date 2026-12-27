/** 浏览器与 API 回归使用的中性评价项，不改变新增门店的空配置默认值。 */
import type { ShopConfig } from "../../src/domain/shops";

/** 构造可被顾客勾选的最少评价项。 */
export function genericReviewFact(itemId: string | null = null) {
  return { id: "fixture_service", dimension: "服务", label: "服务态度友好", itemId, enabled: true };
}

/** 仅当回归场景要开放到店评价且没有任何可用评价项时补一个中性选项。 */
export function reviewReady(shop: ShopConfig): ShopConfig {
  if (!shop.enabledApps.includes("a1") || shop.facts.some((fact) => fact.enabled)) return shop;
  return { ...shop, facts: [...shop.facts, genericReviewFact()] };
}
