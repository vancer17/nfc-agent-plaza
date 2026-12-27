/** 门店登记、可选评价事实及门店照片的前后端契约。 */
import { z } from "zod";
import { shopMapPinSchema } from "./shop-map";
export type { ShopMapPin } from "./shop-map";
import {
  CatalogItemSchema, MerchantCategorySchema, MerchantSchema, NfcCardSchema, TagOptionSchema,
  type MerchantCategory, type NfcCard, type TagOption,
} from "@/domain/a1/schema";

const key = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,90}$/u);
const shortName = z.string().trim().min(1).max(80);
const draftCard = NfcCardSchema.extend({
  // 新点位由服务端分配永久卡号，编辑器创建点位时传空串。
  cardId: z.union([NfcCardSchema.shape.cardId, z.literal("")]),
  pointId: key,
  pointLabel: shortName,
});

export const SHOP_CATEGORIES: Record<MerchantCategory, string> = {
  restaurant: "餐饮", ktv: "KTV", hotel: "酒店", internet_cafe: "网吧", other: "其他/综合",
};

/** 顾客入口在门店内的位置类型，供配置和访问统计共用。 */
export const POINT_TYPE_LABELS: Record<NfcCard["pointType"], string> = {
  entrance: "门店入口", front_desk: "前台", area: "具体区域", other: "其他",
  table: "具体位置", private_room: "具体区域", waiting_area: "等候区域", online: "线上门店",
};

/** 新门店可选择的通用点位类型；旧餐位、包间和等候区在读取时归入具体区域。 */
export const POINT_TYPE_OPTIONS = [
  { value: "entrance", label: "门店入口" },
  { value: "front_desk", label: "前台" },
  { value: "area", label: "具体区域" },
  { value: "other", label: "其他" },
] as const satisfies ReadonlyArray<{ value: NfcCard["pointType"]; label: string }>;

/** 归一旧版行业点位类型，只影响新界面展示和新保存，不改写未编辑的历史记录。 */
export function normalizedPointType(type: NfcCard["pointType"]): NfcCard["pointType"] {
  return type === "table" || type === "private_room" || type === "waiting_area" ? "area" : type;
}

/** 返回点位的通用展示名称；具体桌号或房间名继续由 pointLabel 表达。 */
export function pointTypeLabel(type: NfcCard["pointType"]): string {
  return POINT_TYPE_LABELS[normalizedPointType(type)];
}

export const registerShopSchema = z.object({
  name: shortName, category: MerchantCategorySchema,
}).strict();

/** 一个可选事实拥有具体展示文案、所属评价维度和适用对象。 */
export const shopFactSchema = z.object({
  id: key, dimension: z.string().trim().max(40), label: TagOptionSchema.shape.label,
  itemId: key.nullable(), enabled: z.boolean(),
}).strict();

/** 每张门店图独立保留取景。位置按可移动余量归一化，0.5 居中。 */
export const coverViewSchema = z.discriminatedUnion("fit", [
  z.object({ fit: z.literal("contain") }).strict(),
  z.object({
    fit: z.literal("cover"), x: z.number().min(0).max(1), y: z.number().min(0).max(1),
    zoom: z.number().min(1).max(3),
  }).strict(),
]);
export type CoverView = z.infer<typeof coverViewSchema>;

export const shopPhotoSchema = z.object({
  id: key, itemId: key.nullable(),
  category: z.enum(["exterior", "interior", "facility", "kitchen", "other", "item"]),
  caption: z.string().trim().max(160),
  takenOn: z.union([z.iso.date(), z.literal("")]),
  uploadedAt: z.iso.datetime(), visible: z.boolean(), cover: z.boolean(),
  coverView: coverViewSchema.optional(),
  /** 与评价相册独立。缺少用途标记的旧照片不进入视频生成。 */
  a2Enabled: z.boolean().optional(),
  a2Role: z.enum(["reference", "logo"]).optional(),
}).strict().refine(photo => photo.itemId === null || photo.coverView === undefined, "只有门店照片可以设置封面取景。");

/** 各项顾客服务独立开放，共用门店点位。 */
export const shopAppSchema = z.enum(["a1", "a2", "a3"]);
export type ShopApp = z.infer<typeof shopAppSchema>;

/** 门店可选的入会偏好单选题；省略时使用通用默认问题。 */
export const memberPreferenceSchema = z.object({
  question: z.string().trim().min(1).max(80),
  options: z.array(z.object({
    id: key,
    label: shortName,
  }).strict()).min(2).max(6),
}).strict().refine(
  ({ options }) => new Set(options.map((option) => option.id)).size === options.length &&
    new Set(options.map((option) => option.label)).size === options.length,
  "会员偏好选项标识和文案不能重复。",
);
export type MemberPreference = z.infer<typeof memberPreferenceSchema>;

/** 点位路径、工作台入口与分享名称由门店设置和公开页面共用。 */
export const SHOP_APPLICATIONS = {
  a1: { id: "a1", name: "到店评价", path: "/experience", workspace: "/agents/experience-assistant" },
  a2: { id: "a2", name: "碰卡出片", path: "/video", workspace: "/agents/tap-video" },
  a3: { id: "a3", name: "碰入会", path: "/member", workspace: "/agents/tap-member" },
} as const satisfies Record<ShopApp, { id: ShopApp; name: string; path: string; workspace: string }>;

export const shopConfigSchema = z.object({
  merchant: MerchantSchema.extend({
    id: key, name: shortName, address: z.string().trim().max(200),
    mapPin: shopMapPinSchema.nullable().optional(),
    description: z.string().trim().max(600), businessHours: z.string().trim().max(100),
    reviewTargets: MerchantSchema.shape.reviewTargets.max(8),
  }),
  status: z.enum(["draft", "active", "paused"]),
  enabledApps: z.array(shopAppSchema).max(shopAppSchema.options.length).refine(apps => new Set(apps).size === apps.length, "开通应用不能重复。"),
  a2SamplePack: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/u).nullable(),
  memberPreference: memberPreferenceSchema.nullable().optional(),
  version: z.number().int().positive(),
  items: z.array(CatalogItemSchema.extend({ id: key, name: shortName, description: z.string().trim().max(600) })).max(300),
  cards: z.array(draftCard).max(200),
  facts: z.array(shopFactSchema).max(1200),
  photos: z.array(shopPhotoSchema).max(300),
}).strict();

export type ShopFact = z.infer<typeof shopFactSchema>;
export type ShopPhoto = z.infer<typeof shopPhotoSchema>;
export type ShopConfig = z.infer<typeof shopConfigSchema>;

/** 应用的公开状态取决于门店是否营业及经营者是否开通了这项服务。 */
export function isShopAppOpen(shop: Pick<ShopConfig, "status" | "enabledApps">, app: ShopApp): boolean {
  return shop.status === "active" && shop.enabledApps.includes(app);
}

/** 通用门店入口在任一项顾客服务开放时可用。 */
export function hasOpenShopApp(shop: Pick<ShopConfig, "status" | "enabledApps">): boolean {
  return shop.status === "active" && shop.enabledApps.length > 0;
}

/** 选择评价项目后，同一 ID 或同一展示文案优先采用项目专属配置。 */
export function shopTagOptions(shop: Pick<ShopConfig, "facts">, itemId: string | null): TagOption[] {
  const enabled = shop.facts.filter((fact) => fact.enabled);
  const specific = itemId === null ? [] : enabled.filter((fact) => fact.itemId === itemId);
  const ids = new Set(specific.map((fact) => fact.id));
  const labels = new Set(specific.map((fact) => fact.label));
  const general = enabled.filter((fact) => fact.itemId === null && !ids.has(fact.id) && !labels.has(fact.label));
  return [...specific, ...general].map((fact, index) => ({
    tagId: fact.id, label: fact.label, itemId: fact.itemId, sortOrder: index,
  }));
}

/** 只比较顾客本次选中的文字，调整相册和其他选项不影响正在编写的评论。 */
export function reviewSelectionKey(shop: ShopConfig, itemId: string | null, tagIds: string[]): string {
  const itemName = shop.items.find(item => item.id === itemId)?.name ?? null;
  const options = shopTagOptions(shop, itemId);
  return JSON.stringify([itemName, ...tagIds.map(id => options.find(option => option.tagId === id)?.label ?? null)]);
}

/** 仅向顾客交付已启用事实及商家选择展示的照片。 */
export function publicShop(shop: ShopConfig): ShopConfig {
  const merchant = { ...shop.merchant };
  delete merchant.mapPin;
  return { ...shop, merchant, photos: shop.status === "active" ? shop.photos.filter((p) => p.visible) : [],
    facts: isShopAppOpen(shop, "a1") ? shop.facts.filter((f) => f.enabled) : [] };
}
