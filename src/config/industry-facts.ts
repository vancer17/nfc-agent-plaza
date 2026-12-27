/** 演示与历史样例使用的行业标签词库；新门店不会自动写入，真实门店使用显式评价模板。 */
import { MERCHANT_CATEGORY, TagDefinitionSchema, TagOptionSchema, type TagDefinition } from "@/domain/a1/schema";

/** 各行业可选事实与等义表达，供店主配置和生成器核验事实来源。 */
export const INDUSTRY_REVIEW_TAGS = TagDefinitionSchema.array().parse([
  {
    id: "restaurant_wait_time",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "等位快",
    allowedSurfaceForms: ["等位快", "没怎么等", "进店很快"],
  },
  {
    id: "restaurant_noodle_texture",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "面条筋道",
    allowedSurfaceForms: ["面条筋道", "口感有弹性", "面煮得刚好"],
  },
  {
    id: "restaurant_broth_flavor",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "汤底浓郁",
    allowedSurfaceForms: ["汤底浓郁", "汤味很足", "汤头顺口"],
  },
  {
    id: "restaurant_food_freshness",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "菜品新鲜",
    allowedSurfaceForms: ["菜品新鲜", "配菜新鲜", "食材新鲜"],
  },
  {
    id: "restaurant_scallion_aroma",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "葱油清香",
    allowedSurfaceForms: ["葱油清香", "葱香很足", "葱油味道刚好"],
  },
  {
    id: "restaurant_portion",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "分量足",
    allowedSurfaceForms: ["分量足", "吃得很饱", "份量实在"],
  },
  {
    id: "restaurant_service",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "服务友好",
    allowedSurfaceForms: ["服务友好", "店员很客气", "回应很及时"],
  },
  {
    id: "restaurant_environment",
    category: MERCHANT_CATEGORY.RESTAURANT,
    canonicalLabel: "环境整洁",
    allowedSurfaceForms: ["环境整洁", "桌面干净", "店里很清爽"],
  },
  {
    id: "ktv_soundproofing",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "包厢隔音好",
    allowedSurfaceForms: ["包厢隔音好", "房间很安静", "没被隔壁打扰"],
  },
  {
    id: "ktv_audio_quality",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "音响效果清楚",
    allowedSurfaceForms: ["音响效果清楚", "音质不错", "唱歌很带感"],
  },
  {
    id: "ktv_song_library",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "歌曲库丰富",
    allowedSurfaceForms: ["歌曲库丰富", "想唱的歌都有", "选歌范围广"],
  },
  {
    id: "ktv_song_ordering",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "点歌方便",
    allowedSurfaceForms: ["点歌方便", "点歌屏好用", "切歌很顺手"],
  },
  {
    id: "ktv_cleanliness",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "环境整洁",
    allowedSurfaceForms: ["环境整洁", "包厢干净", "没有异味"],
  },
  {
    id: "ktv_service",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "服务响应快",
    allowedSurfaceForms: ["服务响应快", "叫服务来得快", "工作人员很及时"],
  },
  {
    id: "ktv_value",
    category: MERCHANT_CATEGORY.KTV,
    canonicalLabel: "价格透明",
    allowedSurfaceForms: ["价格透明", "消费清楚", "收费明白"],
  },
  {
    id: "hotel_checkin",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "入住办理快",
    allowedSurfaceForms: ["入住办理快", "前台效率高", "办理很顺利"],
  },
  {
    id: "hotel_room_cleanliness",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "房间干净",
    allowedSurfaceForms: ["房间干净", "客房整洁", "床铺没有灰尘"],
  },
  {
    id: "hotel_bed_comfort",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "床品舒适",
    allowedSurfaceForms: ["床品舒适", "床垫软硬合适", "睡得很舒服"],
  },
  {
    id: "hotel_soundproofing",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "房间安静",
    allowedSurfaceForms: ["房间安静", "隔音不错", "晚上睡得很安稳"],
  },
  {
    id: "hotel_water_facility",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "热水稳定",
    allowedSurfaceForms: ["热水稳定", "洗澡水很足", "空调和热水都好用"],
  },
  {
    id: "hotel_breakfast",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "早餐丰富",
    allowedSurfaceForms: ["早餐丰富", "早餐选择多", "早饭吃得很满足"],
  },
  {
    id: "hotel_service",
    category: MERCHANT_CATEGORY.HOTEL,
    canonicalLabel: "服务周到",
    allowedSurfaceForms: ["服务周到", "前台很耐心", "回应很及时"],
  },
]);

/** 演示门店初始启用的通用选项；正式新店只通过显式评价模板导入。 */
export const GENERAL_REVIEW_OPTIONS = TagOptionSchema.array().parse([
  {
    itemId: null,
    tagId: "restaurant_service",
    label: "服务友好",
    sortOrder: 90,
  },
  {
    itemId: null,
    tagId: "restaurant_environment",
    label: "环境整洁",
    sortOrder: 100,
  },
  {
    itemId: null,
    tagId: "ktv_service",
    label: "服务响应快",
    sortOrder: 90,
  },
  {
    itemId: null,
    tagId: "ktv_value",
    label: "价格透明",
    sortOrder: 100,
  },
  {
    itemId: null,
    tagId: "hotel_service",
    label: "服务周到",
    sortOrder: 90,
  },
]);

/** 根据稳定标识读取标准标签定义。 */
export function getTagDefinitionById(tagId: string): TagDefinition | undefined {
  return INDUSTRY_REVIEW_TAGS.find(
    /** 按稳定 ID 匹配标准体验维度。 */
    (tag) => tag.id === tagId,
  );
}
