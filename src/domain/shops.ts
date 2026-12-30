/** 门店登记、可选评价事实及门店照片的前后端契约。 */
import { z } from "zod";
import { validReviewLinks } from "@/lib/review-platforms";
import { shopMapPinSchema } from "./shop-map";
export type { ShopMapPin } from "./shop-map";
import {
  CatalogItemSchema, MerchantCategorySchema, MerchantSchema, NfcCardSchema, TagOptionSchema,
  type CatalogItem, type MerchantCategory, type NfcCard, type ReviewTarget, type TagOption,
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

/** 每张门店或项目照片独立保留取景。位置按可移动余量归一化，0.5 居中。 */
export const coverViewSchema = z.discriminatedUnion("fit", [
  z.object({ fit: z.literal("contain") }).strict(),
  z.object({
    fit: z.literal("cover"), x: z.number().min(0).max(1), y: z.number().min(0).max(1),
    zoom: z.number().min(1).max(3),
  }).strict(),
]);
export type CoverView = z.infer<typeof coverViewSchema>;

/** 照片归属、展示、取景与出片授权独立保存，cover 仅供门店封面使用。 */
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
}).strict();

/** 各项顾客服务独立开放，共用门店点位。 */
export const shopAppSchema = z.enum(["a1", "a2", "a3", "a5"]);
export type ShopApp = z.infer<typeof shopAppSchema>;

/** 应用设置和实体点位编辑共享的门店配置边界。 */
export const SHOP_ENTRY_LIMITS = {
  /** 入会单选题至少要有两个不同选项。 */
  minPreferenceOptions: 2,
  /** 入会单选题最多展示的选项数。 */
  maxPreferenceOptions: 6,
  /** 预设与自定义评价平台合并计数。 */
  maxPlatforms: 8,
  /** 仅统计经营者维护的实体点位。 */
  maxPoints: 200,
  /** 可选的原生应用跳转地址长度上限。 */
  maxAppUrlLength: 512,
} as const;

/** 检查经营者填写的评价目的地，给抽屉提供字段定位，也供整店保存复核。 */
export function reviewTargetIssue(target: ReviewTarget): {
  field: "displayName" | "webUrl" | "appUrl";
  message: string;
} | null {
  if (!target.displayName.trim()) return { field: "displayName", message: "请填写平台名称。" };
  const url = URL.canParse(target.webUrl) ? new URL(target.webUrl) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    return { field: "webUrl", message: "请填写不含登录凭据的 HTTPS 评价页面链接。" };
  }
  if (!validReviewLinks(target) || (target.appUrl && target.appUrl.length > SHOP_ENTRY_LIMITS.maxAppUrlLength)) {
    return { field: "appUrl", message: target.poiId ? "平台链接与门店不匹配，请重新解析。" : "评价平台 App 跳转地址格式无效。" };
  }
  return null;
}

/** 门店可选的入会偏好单选题；省略时使用通用默认问题。 */
export const memberPreferenceSchema = z.object({
  question: z.string().trim().min(1).max(80),
  options: z.array(z.object({
    id: key,
    label: shortName,
  }).strict()).min(SHOP_ENTRY_LIMITS.minPreferenceOptions).max(SHOP_ENTRY_LIMITS.maxPreferenceOptions),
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
  /** 仅通过商家确认的接待资料启用店长。 */
  a5: { id: "a5", name: "碰卡 AI 店长", path: "/manager", workspace: "/agents/tap-manager" },
} as const satisfies Record<ShopApp, { id: ShopApp; name: string; path: string; workspace: string }>;

/** 门店草稿和上传前检查共用服务端保存上限。 */
export const SHOP_CATALOG_LIMITS = {
  /** 全店项目数。 */
  items: 300,
  /** 包括停用项在内的全店及专属标签总数。 */
  facts: 1200,
  /** 门店与所有项目共用的照片额度。 */
  photos: 300,
} as const;

export const shopConfigSchema = z.object({
  merchant: MerchantSchema.extend({
    id: key, name: shortName, address: z.string().trim().max(200),
    mapPin: shopMapPinSchema.nullable().optional(),
    description: z.string().trim().max(600), businessHours: z.string().trim().max(100),
    reviewTargets: MerchantSchema.shape.reviewTargets.max(SHOP_ENTRY_LIMITS.maxPlatforms),
  }),
  status: z.enum(["draft", "active", "paused"]),
  enabledApps: z.array(shopAppSchema).max(shopAppSchema.options.length).refine(apps => new Set(apps).size === apps.length, "开通应用不能重复。"),
  a2SamplePack: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/u).nullable(),
  memberPreference: memberPreferenceSchema.nullable().optional(),
  version: z.number().int().positive(),
  items: z.array(CatalogItemSchema.extend({
    id: key, name: shortName, description: z.string().trim().max(600), mainPhotoId: key.nullish(),
  })).max(SHOP_CATALOG_LIMITS.items),
  cards: z.array(draftCard).max(SHOP_ENTRY_LIMITS.maxPoints),
  facts: z.array(shopFactSchema).max(SHOP_CATALOG_LIMITS.facts),
  photos: z.array(shopPhotoSchema).max(SHOP_CATALOG_LIMITS.photos),
}).strict();

export type ShopFact = z.infer<typeof shopFactSchema>;
export type ShopPhoto = z.infer<typeof shopPhotoSchema>;
export type ShopConfig = z.infer<typeof shopConfigSchema>;

/** 顾客主页、目录和分享共用的门店封面。指定图优先，其次为首张公开外观图、首张公开门店图。 */
export function selectShopCover(photos: readonly ShopPhoto[]): ShopPhoto | undefined {
  let first: ShopPhoto | undefined;
  let exterior: ShopPhoto | undefined;
  for (const photo of photos) {
    if (!photo.visible || photo.itemId !== null) continue;
    if (photo.cover) return photo;
    if (photo.category === "exterior") exterior ??= photo;
    first ??= photo;
  }
  return exterior ?? first;
}

/** 只从本项目公开图中选主图，未指定或失效时使用首张，保持相册和出片素材的顺序。 */
export function selectItemCover(
  photos: readonly ShopPhoto[], item: Pick<CatalogItem, "id" | "mainPhotoId">,
): ShopPhoto | undefined {
  let first: ShopPhoto | undefined;
  for (const photo of photos) {
    if (!photo.visible || photo.itemId !== item.id) continue;
    if (!item.mainPhotoId || photo.id === item.mainPhotoId) return photo;
    first ??= photo;
  }
  return first;
}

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

/** 保留顾客已选的全店标签。项目覆盖同名全店标签时，换用当前可见编号，不跨项目携带专属标签。 */
export function retainedShopTags(
  shop: Pick<ShopConfig, "facts">, options: TagOption[], selected: string[], nextItemId: string | null,
): string[] {
  const general = new Set(shopTagOptions(shop, null).map(tag => tag.label));
  const next = shopTagOptions(shop, nextItemId);
  return selected.flatMap(id => {
    const label = options.find(tag => tag.tagId === id)?.label;
    const match = label && general.has(label) && next.find(tag => tag.label === label);
    return match ? [match.tagId] : [];
  });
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
  merchant.reviewTargets = isShopAppOpen(shop, "a1") ? merchant.reviewTargets
    .filter(/** 已确认的分店和合法旧链接才能进入顾客页面。 */ target =>
      !target.needsConfirmation && (!target.poiId || target.verifiedAt) && !reviewTargetIssue(target))
    .map(/** 仅分发跳转所需字段，核对资料和时间留在工作台。 */ target => {
      const { id, platform, displayName, webUrl, appUrl, poiId, reviewAppUrl, targetType } = target;
      return { id, platform, displayName, webUrl, appUrl, poiId, reviewAppUrl, targetType };
    }) : [];
  const photos = shop.status === "active" ? shop.photos.filter(
    /** 未开放相册展示的素材即使可出片也不进入公开列表。 */
    (photo: ShopPhoto): boolean => photo.visible,
  ) : [];
  const items = shop.items.map(
    /** 店长的介绍与报价仅通过接待投影分发，其他顾客页面仍只接收原有的项目资料。 */
    (item: CatalogItem): CatalogItem => {
      const visible = { ...item };
      delete visible.publicDescription;
      delete visible.price;
      if (item.mainPhotoId && selectItemCover(photos, item)?.id !== item.mainPhotoId) visible.mainPhotoId = null;
      return visible;
    },
  );
  return { ...shop, merchant, items, photos,
    facts: isShopAppOpen(shop, "a1") ? shop.facts.filter(
      /** 仅公开已启用的评价标签。 */
      (fact: ShopFact): boolean => fact.enabled,
    ) : [],
  };
}
