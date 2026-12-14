/**
 * A1 测试场景与历史素材。
 *
 * 提供面馆、KTV 和酒店三类可演示场景。标签展示文案按项目变化，
 * 统一映射到行业标准 tagId，供隔离测试和历史样例验证使用。
 */
import { GENERAL_REVIEW_OPTIONS, INDUSTRY_REVIEW_TAGS } from "./industry-facts";
export { getTagDefinitionById } from "./industry-facts";

import {
  CatalogItemSchema,
  MERCHANT_CATEGORY,
  MerchantSchema,
  NfcCardSchema,
  POINT_TYPE,
  REVIEW_PLATFORM,
  TagOptionSchema,
  type CatalogItem,
  type Merchant,
  type NfcCard,
  type TagOption,
} from "@/domain/a1/schema";

/** 经 Zod 校验的 A1 演示数据集合。 */
export const A1_DEMO_DATA = {
  merchants: MerchantSchema.array().parse([
    {
      id: "merchant_noodle",
      name: "槐序面馆",
      category: MERCHANT_CATEGORY.RESTAURANT,
      categoryLabel: "面食小馆",
      description: "主打现煮手擀面和时令小菜，适合附近上班族快速用餐。",
      address: "安福路 88 号一层",
      businessHours: "11:00–21:30",
      reviewTargets: [
        {
          id: "target_noodle_dianping",
          platform: REVIEW_PLATFORM.DIANPING,
          displayName: "大众点评",
          webUrl: "https://www.dianping.com/",
          appUrl: "dianping://",
        },
      ],
    },
    {
      id: "merchant_ktv",
      name: "星河 KTV",
      category: MERCHANT_CATEGORY.KTV,
      categoryLabel: "量贩式 KTV",
      description: "朋友聚会与小型团建空间，提供多种主题包厢和自助点歌。",
      address: "滨江中心 B 座 5 层",
      businessHours: "12:00–次日 02:00",
      reviewTargets: [
        {
          id: "target_ktv_meituan",
          platform: REVIEW_PLATFORM.MEITUAN,
          displayName: "美团",
          webUrl: "https://www.meituan.com/",
          appUrl: "imeituan://",
        },
      ],
    },
    {
      id: "merchant_hotel",
      name: "云栖酒店",
      category: MERCHANT_CATEGORY.HOTEL,
      categoryLabel: "城市精品酒店",
      description: "靠近商圈和地铁站的城市酒店，提供安静客房与自助早餐。",
      address: "云端路 16 号",
      businessHours: "24 小时营业",
      reviewTargets: [
        {
          id: "target_hotel_dianping",
          platform: REVIEW_PLATFORM.DIANPING,
          displayName: "大众点评",
          webUrl: "https://www.dianping.com/",
          appUrl: "dianping://",
        },
        {
          id: "target_hotel_meituan",
          platform: REVIEW_PLATFORM.MEITUAN,
          displayName: "美团",
          webUrl: "https://www.meituan.com/",
          appUrl: "imeituan://",
        },
      ],
    },
  ]),
  cards: NfcCardSchema.array().parse([
    {
      cardId: "N8D2A1",
      merchantId: "merchant_noodle",
      pointId: "noodle_table_03",
      pointType: POINT_TYPE.TABLE,
      pointLabel: "三楼窗边桌台",
    },
    {
      cardId: "K5V7B2",
      merchantId: "merchant_ktv",
      pointId: "ktv_room_288",
      pointType: POINT_TYPE.PRIVATE_ROOM,
      pointLabel: "288 号主题包厢",
    },
    {
      cardId: "H9T3L4",
      merchantId: "merchant_hotel",
      pointId: "hotel_frontdesk",
      pointType: POINT_TYPE.FRONT_DESK,
      pointLabel: "一层前台",
    },
  ]),
  items: CatalogItemSchema.array().parse([
    {
      id: "beef_noodle",
      merchantId: "merchant_noodle",
      name: "红烧牛肉面",
      description: "现煮手擀面、慢炖牛肉和清润汤底，可加一份时令小菜。",
      type: "dish",
    },
    {
      id: "scallion_noodle",
      merchantId: "merchant_noodle",
      name: "葱油拌面",
      description: "现煮细面搭配现熬葱油，口味清爽，适合快速午间用餐。",
      type: "dish",
    },
    {
      id: "ktv_small_room",
      merchantId: "merchant_ktv",
      name: "晚场小包",
      description: "适合 4–6 人的主题小包，含基础饮品、无线麦克风和自助点歌。",
      type: "package",
    },
    {
      id: "hotel_king_room",
      merchantId: "merchant_hotel",
      name: "城市景观大床房",
      description: "含一张大床、独立卫浴、空调、热水和自助早餐。",
      type: "room",
    },
  ]),
  tags: INDUSTRY_REVIEW_TAGS,
  tagOptions: TagOptionSchema.array().parse([
    ...GENERAL_REVIEW_OPTIONS,
    {
      itemId: "beef_noodle",
      tagId: "restaurant_wait_time",
      label: "等位快",
      sortOrder: 10,
    },
    {
      itemId: "beef_noodle",
      tagId: "restaurant_noodle_texture",
      label: "面条筋道",
      sortOrder: 20,
    },
    {
      itemId: "beef_noodle",
      tagId: "restaurant_broth_flavor",
      label: "汤底浓郁",
      sortOrder: 30,
    },
    {
      itemId: "beef_noodle",
      tagId: "restaurant_food_freshness",
      label: "菜品新鲜",
      sortOrder: 40,
    },
    {
      itemId: "beef_noodle",
      tagId: "restaurant_portion",
      label: "分量足",
      sortOrder: 50,
    },
    {
      itemId: "scallion_noodle",
      tagId: "restaurant_wait_time",
      label: "等位快",
      sortOrder: 10,
    },
    {
      itemId: "scallion_noodle",
      tagId: "restaurant_noodle_texture",
      label: "面条筋道",
      sortOrder: 20,
    },
    {
      itemId: "scallion_noodle",
      tagId: "restaurant_scallion_aroma",
      label: "葱油清香",
      sortOrder: 30,
    },
    {
      itemId: "scallion_noodle",
      tagId: "restaurant_portion",
      label: "分量正好",
      sortOrder: 40,
    },
    {
      itemId: "ktv_small_room",
      tagId: "ktv_soundproofing",
      label: "包厢隔音好",
      sortOrder: 10,
    },
    {
      itemId: "ktv_small_room",
      tagId: "ktv_audio_quality",
      label: "音响清楚",
      sortOrder: 20,
    },
    {
      itemId: "ktv_small_room",
      tagId: "ktv_song_library",
      label: "歌曲库丰富",
      sortOrder: 30,
    },
    {
      itemId: "ktv_small_room",
      tagId: "ktv_song_ordering",
      label: "点歌方便",
      sortOrder: 40,
    },
    {
      itemId: "ktv_small_room",
      tagId: "ktv_cleanliness",
      label: "包厢干净",
      sortOrder: 50,
    },
    {
      itemId: "hotel_king_room",
      tagId: "hotel_checkin",
      label: "入住办理快",
      sortOrder: 10,
    },
    {
      itemId: "hotel_king_room",
      tagId: "hotel_room_cleanliness",
      label: "房间干净",
      sortOrder: 20,
    },
    {
      itemId: "hotel_king_room",
      tagId: "hotel_bed_comfort",
      label: "床品舒适",
      sortOrder: 30,
    },
    {
      itemId: "hotel_king_room",
      tagId: "hotel_soundproofing",
      label: "房间安静",
      sortOrder: 40,
    },
    {
      itemId: "hotel_king_room",
      tagId: "hotel_water_facility",
      label: "热水稳定",
      sortOrder: 50,
    },
    {
      itemId: "hotel_king_room",
      tagId: "hotel_breakfast",
      label: "早餐丰富",
      sortOrder: 60,
    },
  ]),
};

/** 从可打开的卡片得到广场实际支持的商户及点位。 */
export const A1_SCENARIOS = A1_DEMO_DATA.cards.map((card) => {
  const merchant = getMerchantById(card.merchantId);
  if (!merchant) throw new Error(`演示点位缺少商户配置：${card.cardId}`);
  return { card, merchant };
});

/** 根据 NFC 短码读取卡片配置。 */
export function getCardByCardId(cardId: string): NfcCard | undefined {
  return A1_DEMO_DATA.cards.find(
    /** 按六位短码匹配 NFC 卡片。 */
    (card) => card.cardId === cardId,
  );
}

/** 根据商户标识读取商户配置。 */
export function getMerchantById(merchantId: string): Merchant | undefined {
  return A1_DEMO_DATA.merchants.find(
    /** 按稳定标识匹配商户。 */
    (merchant) => merchant.id === merchantId,
  );
}

/** 读取指定商户的全部体验项目。 */
export function getItemsByMerchantId(merchantId: string): CatalogItem[] {
  return A1_DEMO_DATA.items.filter(
    /** 仅返回属于指定商户的项目。 */
    (item) => item.merchantId === merchantId,
  );
}

/** 读取指定项目或品类场景下已审核的标签选项。 */
export function getTagOptionsForContext(
  merchant: Merchant,
  itemId: string | null,
): TagOption[] {
  const merchantTagIds = new Set(
    A1_DEMO_DATA.tags
      .filter(
        /** 只使用当前商户品类的标准维度。 */
        (tag) => tag.category === merchant.category,
      )
      .map(
        /** 提取品类允许的标签标识。 */
        (tag) => tag.id,
      ),
  );

  return A1_DEMO_DATA.tagOptions
    .filter(
      /** 同时保留项目标签和品类级公共标签。 */
      (option) =>
        merchantTagIds.has(option.tagId) &&
        (option.itemId === null || option.itemId === itemId),
    )
    .sort(
      /** 按人工审核的展示顺序排列标签。 */
      (left, right) => left.sortOrder - right.sortOrder,
    );
}

/** 读取当前商户中除已选项目外的其他项目名称。 */
export function getOtherItemNames(
  merchantId: string,
  selectedItemId: string | null,
): string[] {
  return getItemsByMerchantId(merchantId)
    .filter(
      /** 排除顾客已经选择的项目。 */
      (item) => item.id !== selectedItemId,
    )
    .map(
      /** 提取不能出现在草稿中的其他项目名称。 */
      (item) => item.name,
    );
}

/** 根据稳定标识读取项目配置。 */
export function getItemById(itemId: string): CatalogItem | undefined {
  return A1_DEMO_DATA.items.find(
    /** 按稳定标识匹配体验项目。 */
    (item) => item.id === itemId,
  );
}
