/**
 * A1 演示数据一致性测试。
 *
 * 验证卡片到商户、项目到标签的引用完整，避免运行时出现悬空配置。
 */
import { describe, expect, it } from "vitest";
import {
  A1_DEMO_DATA,
  getCardByCardId,
  getItemsByMerchantId,
  getMerchantById,
  getTagDefinitionById,
  getTagOptionsForContext,
} from "./demo-data";

describe("A1 Demo 数据" /** 验证场景配置中的引用关系完整。 */, () => {
  it("每张卡片都指向有效商户" /** 验证 NFC 卡片到商户的引用。 */, () => {
    for (const card of A1_DEMO_DATA.cards) {
      expect(getMerchantById(card.merchantId)).toBeDefined();
    }
  });

  it("每个商户都有体验项目和可用标签" /** 验证三个品类都能走通项目选择。 */, () => {
    for (const merchant of A1_DEMO_DATA.merchants) {
      const items = getItemsByMerchantId(merchant.id);
      expect(items.length).toBeGreaterThan(0);
      const tags = getTagOptionsForContext(merchant, items[0]?.id ?? null);
      expect(tags.length).toBeGreaterThanOrEqual(5);
    }
  });

  it("每个标签选项都映射到标准维度" /** 验证展示文案不会产生悬空 tagId。 */, () => {
    for (const option of A1_DEMO_DATA.tagOptions) {
      expect(getTagDefinitionById(option.tagId)).toBeDefined();
    }
  });

  it("可以按六位短码读取卡片" /** 验证 NFC 路由的短码解析。 */, () => {
    expect(getCardByCardId("N8D2A1")?.pointType).toBe("table");
  });
});
