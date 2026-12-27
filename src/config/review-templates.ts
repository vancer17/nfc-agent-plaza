/** 经营者可显式导入的评价模板。模板不写入新店默认配置，也不包含具体门店演示内容。 */
import type { MerchantCategory } from "@/domain/a1/schema";

/** 单个模板提供的统计维度与顾客可选描述。 */
export interface ReviewTemplateFact {
  dimension: string;
  label: string;
}

/** 可在评价项目或通用评价项中复用的一组可选描述。 */
export interface ReviewTemplate {
  id: string;
  name: string;
  description: string;
  recommendedFor?: MerchantCategory;
  facts: readonly ReviewTemplateFact[];
}

/** 内置模板均为可选起点，不包含面条、汤底等单一门店内容。 */
export const REVIEW_TEMPLATES: readonly ReviewTemplate[] = [
  {
    id: "general-service",
    name: "通用服务",
    description: "适用于多数线下门店的服务、环境与价格评价。",
    facts: [
      { dimension: "服务", label: "服务态度友好" },
      { dimension: "效率", label: "响应及时" },
      { dimension: "环境", label: "环境整洁" },
      { dimension: "价格", label: "价格透明" },
    ],
  },
  {
    id: "restaurant-general",
    name: "餐饮通用",
    description: "适用于正餐、快餐、咖啡、烘焙等餐饮门店。",
    recommendedFor: "restaurant",
    facts: [
      { dimension: "口味", label: "口味满意" },
      { dimension: "分量", label: "分量合适" },
      { dimension: "食材", label: "食材新鲜" },
      { dimension: "效率", label: "出餐速度合适" },
      { dimension: "服务", label: "服务友好" },
      { dimension: "环境", label: "环境整洁" },
    ],
  },
  {
    id: "retail-general",
    name: "商品零售",
    description: "适用于零售、电商和综合商品门店。",
    recommendedFor: "other",
    facts: [
      { dimension: "商品", label: "商品质量满意" },
      { dimension: "商品", label: "商品种类丰富" },
      { dimension: "价格", label: "价格合理" },
      { dimension: "服务", label: "服务耐心" },
      { dimension: "环境", label: "购物环境舒适" },
    ],
  },
  {
    id: "ktv-general",
    name: "娱乐空间",
    description: "适用于 KTV、桌游、影音室等按空间消费的门店。",
    recommendedFor: "ktv",
    facts: [
      { dimension: "设备", label: "设备运行稳定" },
      { dimension: "内容", label: "可选内容丰富" },
      { dimension: "空间", label: "空间体验舒适" },
      { dimension: "环境", label: "环境整洁安静" },
      { dimension: "服务", label: "服务响应及时" },
      { dimension: "价格", label: "价格透明" },
    ],
  },
  {
    id: "hotel-general",
    name: "住宿通用",
    description: "适用于酒店、民宿和短租住宿。",
    recommendedFor: "hotel",
    facts: [
      { dimension: "卫生", label: "房间干净" },
      { dimension: "睡眠", label: "床品舒适" },
      { dimension: "安静", label: "房间安静" },
      { dimension: "设施", label: "热水和空调稳定" },
      { dimension: "服务", label: "入住办理顺畅" },
      { dimension: "餐食", label: "早餐满意" },
    ],
  },
  {
    id: "internet-cafe-general",
    name: "上网与机位",
    description: "适用于网吧、电竞馆和其他按时使用设备的门店。",
    recommendedFor: "internet_cafe",
    facts: [
      { dimension: "设备", label: "设备配置流畅" },
      { dimension: "网络", label: "网络稳定" },
      { dimension: "座位", label: "座位舒适" },
      { dimension: "环境", label: "环境整洁" },
      { dimension: "服务", label: "服务响应及时" },
      { dimension: "价格", label: "价格透明" },
    ],
  },
];

/** 按当前行业把推荐模板排前，但保留全部模板供商户自由选择。 */
export function orderedReviewTemplates(category: MerchantCategory): readonly ReviewTemplate[] {
  return [...REVIEW_TEMPLATES].sort((left, right) => {
    const rank = (value: ReviewTemplate) => value.recommendedFor === category ? 0 : value.recommendedFor ? 2 : 1;
    return rank(left) - rank(right);
  });
}
