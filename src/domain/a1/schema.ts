/**
 * A1 体验辅助业务域。
 *
 * 本文件是卡片、商户、体验项目、标签、LLM 草稿和顾客反馈的唯一权威契约。
 * 页面、API 与测试只从这里派生类型，避免复制状态和字段定义。
 */
import { z } from "zod";
import { catalogPriceSchema } from "../catalog-price";
import { containsContact, photoObservationsSchema } from "../vision/evidence";
import { countGraphemes, DRAFT_MAX_LENGTH, NOTE_MAX_LENGTH } from "./draft-text";

/** 商户经营品类。 */
export const MERCHANT_CATEGORY = {
  /** 餐饮门店。 */
  RESTAURANT: "restaurant",
  /** KTV 等娱乐门店。 */
  KTV: "ktv",
  /** 酒店住宿门店。 */
  HOTEL: "hotel",
  /** 提供上机、包间等服务的网吧。 */
  INTERNET_CAFE: "internet_cafe",
  /** 不在现有垂直模板内或采用综合经营的门店。 */
  OTHER: "other",
} as const;

/** 商户经营品类的 Zod 校验器。 */
export const MerchantCategorySchema = z.enum(MERCHANT_CATEGORY);

/** 商户经营品类字面量联合类型。 */
export type MerchantCategory = z.infer<typeof MerchantCategorySchema>;

/** 顾客入口所在的实体点位或线上门店。 */
export const POINT_TYPE = {
  /** 餐桌或桌台。 */
  TABLE: "table",
  /** 未细分物理位置的通用门店入口。 */
  ENTRANCE: "entrance",
  /** 前台或收银台。 */
  FRONT_DESK: "front_desk",
  /** KTV、酒店等私密空间入口。 */
  PRIVATE_ROOM: "private_room",
  /** 等位区或公共等待区。 */
  WAITING_AREA: "waiting_area",
  /** 门店内的通用区域或具体位置。 */
  AREA: "area",
  /** 其他自定义点位。 */
  OTHER: "other",
  /** 系统维护的独立门店网页入口。 */
  ONLINE: "online",
} as const;

/** NFC 卡片点位的 Zod 校验器。 */
export const PointTypeSchema = z.enum(POINT_TYPE);

/** NFC 卡片点位字面量联合类型。 */
export type PointType = z.infer<typeof PointTypeSchema>;

/** A1 草稿允许跳转的评价平台。 */
export const REVIEW_PLATFORM = {
  /** 大众点评。 */
  DIANPING: "dianping",
  /** 美团。 */
  MEITUAN: "meituan",
  /** 抖音生活服务。 */
  DOUYIN: "douyin",
  /** 小红书地点。 */
  XIAOHONGSHU: "xiaohongshu",
} as const;

/** 评价平台稳定标识；内置平台使用预设值，自定义平台使用商户生成的稳定标识。 */
export type ReviewPlatform = string;

/** 评价平台 Zod 校验器；新门店可使用内置预设或自定义平台。 */
export const ReviewPlatformSchema = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,40}$/u);

/** 顾客反馈的业务状态。 */
export const REVIEW_FEEDBACK_STATUS = {
  /** 顾客确认给门店的反馈草稿，保留历史存储值。 */
  PUBLIC_DRAFT: "public_draft",
  /** 保留旧版内部反馈的存储值。 */
  INTERNAL_FEEDBACK: "internal_feedback",
} as const;

/** 顾客反馈状态的 Zod 校验器。 */
export const ReviewFeedbackStatusSchema = z.enum(REVIEW_FEEDBACK_STATUS);

/** LLM 可以选择的表达风格。 */
export const REVIEW_DRAFT_STYLE = {
  /** 自然口语。 */
  NATURAL: "natural",
  /** 围绕体验项目展开的具体表达。 */
  SPECIFIC: "specific",
  /** 简短克制的表达。 */
  CONCISE: "concise",
} as const;

/** 草稿风格字面量联合类型。 */
export type ReviewDraftStyle =
  (typeof REVIEW_DRAFT_STYLE)[keyof typeof REVIEW_DRAFT_STYLE];

/** 草稿风格 Zod 校验器。 */
export const ReviewDraftStyleSchema = z.enum(REVIEW_DRAFT_STYLE);

/** 商户可跳转的平台配置。 */
export const ReviewTargetSchema = z.object({
  /** 平台配置稳定标识。 */
  id: z.string().min(1),
  /** 平台类型。 */
  platform: ReviewPlatformSchema,
  /** 顾客界面展示的平台名称。 */
  displayName: z.string().min(1),
  /** 不依赖 App Scheme 的网页兜底地址。 */
  webUrl: z.string().url(),
  /** 可选 App Scheme，仅作为尽力跳转。 */
  appUrl: z.string().min(1).optional(),
  /** 仅解析绑定的门店拥有平台标识。长数字必须以字符串保存。 */
  poiId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u).optional(),
  /** 商户核对分店用的分享资料，不向顾客分发。 */
  storeName: z.string().trim().min(1).max(120).optional(),
  storeAddress: z.string().trim().min(1).max(240).optional(),
  /** 已知可直达空白写评价页的 App 地址，门店主页仍保留在 appUrl。 */
  reviewAppUrl: z.string().min(1).optional(),
  targetType: z.enum(["store", "review"]).optional(),
  /** 仅用于解析预览，平台登录页等情况需经营者试打开核对。 */
  needsConfirmation: z.boolean().optional(),
  /** 经营者核对分店的时间，不代表平台验证或顾客已发布。 */
  verifiedAt: z.iso.datetime().optional(),
});

/** 商户平台配置类型。 */
export type ReviewTarget = z.infer<typeof ReviewTargetSchema>;

/** 参与 A1 演示的商户。 */
export const MerchantSchema = z.object({
  /** 商户稳定标识。 */
  id: z.string().min(1),
  /** 商户展示名称。 */
  name: z.string().min(1),
  /** 商户经营品类。 */
  category: MerchantCategorySchema,
  /** 商户品类中文名称。 */
  categoryLabel: z.string().min(1),
  /** 商户简短介绍。 */
  description: z.string(),
  /** 商户地址。 */
  address: z.string(),
  /** 营业时间展示文本。 */
  businessHours: z.string(),
  /** 顾客可主动打开的评价平台。 */
  reviewTargets: z.array(ReviewTargetSchema),
});

/** 商户数据类型。 */
export type Merchant = z.infer<typeof MerchantSchema>;

/** 评价项目类型；旧类型保留读取兼容，新界面只写入通用类型。 */
export const CATALOG_ITEM_TYPE = {
  /** 实物商品。 */
  PRODUCT: "product",
  /** 房间、场地等体验空间。 */
  SPACE: "space",
  /** 多项内容组成的组合项目。 */
  PACKAGE: "package",
  /** 人工或技术服务。 */
  SERVICE: "service",
  /** 座位、机位或具体点位。 */
  SEAT: "seat",
  /** 未分类或由商户自定义名称的项目。 */
  CUSTOM: "custom",
  /** 旧版餐饮项目标识，仅用于历史数据兼容。 */
  LEGACY_DISH: "dish",
  /** 旧版房间项目标识，仅用于历史数据兼容。 */
  LEGACY_ROOM: "room",
} as const;

/** 评价项目类型校验器。 */
export const CatalogItemTypeSchema = z.enum(CATALOG_ITEM_TYPE);

/** 评价项目类型字面量联合类型。 */
export type CatalogItemType = z.infer<typeof CatalogItemTypeSchema>;

/** 顾客可以选择的商品、服务、空间或其他评价项目。 */
export const CatalogItemSchema = z.object({
  /** 体验项目稳定标识。 */
  id: z.string().min(1),
  /** 所属商户标识。 */
  merchantId: z.string().min(1),
  /** 项目展示名称。 */
  name: z.string().min(1),
  /** 到店评价的项目说明，供评价选择页和标签生成使用。 */
  description: z.string(),
  /** 店长接待的公开介绍，不回退到评价项目说明。 */
  publicDescription: z.string().trim().max(500).optional(),
  /** 门店维护的对外报价，未提供时不得推断金额。 */
  price: catalogPriceSchema.optional(),
  /** 通用项目类型；未提供时落入其他类型。 */
  type: CatalogItemTypeSchema.default(CATALOG_ITEM_TYPE.CUSTOM),
  /** 商户自定义的类型展示名称，不改变稳定类型。 */
  typeLabel: z.string().trim().max(24).optional(),
  /** 指定本项目的公开主图；null 恢复自动选取，旧版项目可省略。 */
  mainPhotoId: z.string().trim().min(1).nullish(),
});

/** 体验项目数据类型。 */
export type CatalogItem = z.infer<typeof CatalogItemSchema>;

/** 标准体验维度定义。 */
export const TagDefinitionSchema = z.object({
  /** 稳定标签标识，用于商家统计。 */
  id: z.string().min(1),
  /** 标签所属商户品类。 */
  category: MerchantCategorySchema,
  /** 标准维度名称。 */
  canonicalLabel: z.string().min(1),
  /** 允许表达的同义短语。 */
  allowedSurfaceForms: z.array(z.string().min(1)).min(1),
});

/** 标准体验维度类型。 */
export type TagDefinition = z.infer<typeof TagDefinitionSchema>;

/** 项目和品类标签到标准维度的展示映射。 */
export const TagOptionSchema = z.object({
  /** 标签对应的项目；为空时表示品类级标签。 */
  itemId: z.string().nullable(),
  /** 标准体验维度标识。 */
  tagId: z.string().min(1),
  /** 当前场景展示给顾客的中文标签。 */
  label: z.string().trim().min(1).max(40),
  /** 标签展示顺序。 */
  sortOrder: z.number().int().nonnegative(),
});

/** 场景标签选项类型。 */
export type TagOption = z.infer<typeof TagOptionSchema>;

/** 顾客入口配置：实体 NFC 点位和系统维护的线上门店入口。 */
export const NfcCardSchema = z.object({
  /** 写入 NDEF URL 的六位短码。 */
  cardId: z.string().regex(/^[A-Z0-9]{6}$/, "卡片短码必须是六位大写字母或数字"),
  /** 卡片所属商户。 */
  merchantId: z.string().min(1),
  /** 物理点位稳定标识。 */
  pointId: z.string().min(1),
  /** 点位业务类型。 */
  pointType: PointTypeSchema,
  /** 点位中文展示名称。 */
  pointLabel: z.string().min(1),
});

/** NFC 卡片数据类型。 */
export type NfcCard = z.infer<typeof NfcCardSchema>;

/** 应用层按用户可见的字素校验，避免截断组合表情。 */
const draftText = z.string().refine((value) => countGraphemes(value) <= DRAFT_MAX_LENGTH, {
  message: `草稿最多 ${DRAFT_MAX_LENGTH} 字`,
});

/** 候选和成稿共用字数边界，独立识图接口仍使用自己的短选项。 */
export const reviewParagraphSchema = draftText.trim().min(1);
export const MAX_REVIEW_PARAGRAPHS = 4;
const experienceDetailsSchema = z.array(reviewParagraphSchema).max(MAX_REVIEW_PARAGRAPHS);
const customerNote = z.string().refine((value) => countGraphemes(value) <= NOTE_MAX_LENGTH, {
  message: `体验补充最多 ${NOTE_MAX_LENGTH} 字`,
});

/** multipart 的照片在服务端单独解码校验。JSON 请求必须另有素材。 */
export const ReviewPhotoRequestSchema = z
  .object({
    /** 请求类型。 */
    type: z.literal("review_draft"),
    /** 请求关联标识，用于日志和排查。 */
    requestId: z.string().uuid(),
    /** 已由页面完成初步选择的结构化信号。 */
    payload: z
      .object({
        /** NFC 卡片短码。 */
        cardId: z.string().regex(/^[A-Z0-9]{6}$/),
        /** 全星级共用到店评价起草流程。 */
        score: z.number().int().min(1).max(5),
        /** 顾客主动选择的体验项目。 */
        itemId: z.string().trim().min(1).nullable(),
        /** 顾客确认、尚未匹配门店项目的照片候选名称，不传原图。 */
        photoItemName: z.string().trim().min(1).max(80).optional(),
        /** 照片中可见的客观细节，不将图片或识别出的候选感受传给写作模型。 */
        photoObservations: photoObservationsSchema.optional(),
        /** 只包含顾客主动选择的回答。 */
        experienceDetails: experienceDetailsSchema.optional(),
        /** 顾客主动勾选的体验标签，允许只填原话。 */
        tagIds: z
          .array(z.string().min(1))
          .max(3)
          .refine(
            /** 确保顾客提交的标签没有重复项。 */
            (values) => new Set(values).size === values.length,
            {
              message: "标签不能重复",
            },
          ),
        selectionKey: z.string().max(1200).optional(),
        /** 顾客自述的体验细节。 */
        customerNote: customerNote.optional(),
        /** 合入新增感受或换稿时保留顾客正在编辑的全文。 */
        previousDraft: draftText.optional(),
        /** 本次生成的版本序号。 */
        variation: z.number().int().min(1).max(3),
      })
      .strict()
      .refine((input) => !input.photoObservations?.some(containsContact) &&
        !input.experienceDetails?.some(containsContact) && !(input.photoItemName && containsContact(input.photoItemName)), {
        message: "请移除识别内容中的联系方式或链接。",
      })
      .refine((input) => !input.photoItemName || !input.itemId, {
        message: "已关联项目时无需提交照片识别名称。",
      }),
  })
  .strict();

export const ReviewDraftRequestSchema = ReviewPhotoRequestSchema.refine(({ payload: input }) =>
  Boolean(input.itemId || input.photoItemName || input.tagIds.length ||
    input.customerNote?.trim() || input.photoObservations?.length || input.experienceDetails?.length), {
  message: "请添加照片、选择项目或标签，或填写感受。",
});

/** A1 草稿请求类型。 */
export type ReviewDraftRequest = z.infer<typeof ReviewDraftRequestSchema>;

/** 模型一次返回完整正文，并标记本次表达采用的材料。 */
export const ReviewDraftModelOutputSchema = z
  .object({
    /** 给顾客查看、编辑和确认的完整评价。 */
    text: z.string().min(1).describe(`最多 ${DRAFT_MAX_LENGTH} 个可见字素`),
    /** 仅包含正文实际采用的已选标签；可单独使用顾客补充。 */
    sourceTagIds: z.array(z.string().min(1)).max(3),
    /** 正文使用了所选项目时填写其 ID，否则为空。 */
    sourceItemId: z.string().min(1).nullable(),
    /** 正文采用了顾客补充，可以保留原话或自然改写。 */
    usedCustomerNote: z.boolean(),
  })
  .strict();

/** 模型草稿输出类型。 */
export type ReviewDraftModelOutput = z.infer<
  typeof ReviewDraftModelOutputSchema
>;

/** 通过服务端业务校验后返回给浏览器的草稿。 */
export const ReviewDraftResponseSchema = z.object({
  /** 响应类型。 */
  kind: z.literal("review_draft"),
  /** 与请求一致的关联标识。 */
  requestId: z.string().uuid(),
  /** 可供顾客编辑的短文本。 */
  text: draftText.min(1),
  /** 历史响应兼容字段，新生成的正文始终来自模型，值为 false。 */
  fallback: z.boolean(),
  /** 草稿中声明的已选项目，未选项目时必须为空。 */
  sourceItemId: z.string().nullable(),
  /** 草稿中声明的已选标签。 */
  sourceTagIds: z.array(z.string().min(1)).max(3),
  /** 草稿采用了顾客补充，旧客户端可以省略。 */
  usedCustomerNote: z.boolean().optional(),
  /** 未点选的感受不作为反馈或评价正文。 */
  suggestions: experienceDetailsSchema.optional(),
  /** 本次表达风格。 */
  style: ReviewDraftStyleSchema,
});

/** 服务端返回的草稿类型。 */
export type ReviewDraftResponse = z.infer<typeof ReviewDraftResponseSchema>;

/** 素材只有中性话题时，允许模型提供可选的感受，不把空稿当成成功起草。 */
export const ReviewGenerationResultSchema = z.discriminatedUnion("kind", [
  ReviewDraftResponseSchema,
  z.strictObject({
    kind: z.literal("review_suggestions"), requestId: z.string().uuid(),
    suggestions: experienceDetailsSchema.min(2),
  }),
]);
export type ReviewGenerationResult = z.infer<typeof ReviewGenerationResultSchema>;
export type ReviewSuggestions = Extract<ReviewGenerationResult, { kind: "review_suggestions" }>;

/** 触点事件的入口来源。 */
export const TAP_SOURCE = {
  /** 顾客打开卡片地址。 */
  CARD_OPEN: "card_open",
  /** 商家在广场场景中显式启动演示。 */
  SCENARIO_DEMO: "scenario_demo",
} as const;

/** 顾客卡入口和广场模拟触碰共用的事件。 */
export const TapEventSchema = z.object({
  /** 事件来源；旧版事件来自顾客卡片入口。 */
  source: z.enum(TAP_SOURCE).default(TAP_SOURCE.CARD_OPEN),
  /** 触碰事件稳定标识。 */
  eventId: z.string().uuid(),
  /** 被触碰的卡片短码。 */
  cardId: z.string().min(1),
  /** 卡片所属商户。 */
  merchantId: z.string().min(1),
  /** 物理点位稳定标识。 */
  pointId: z.string().min(1),
  /** 物理点位业务类型。 */
  pointType: PointTypeSchema,
  /** 顾客触碰或打开页面的时间。 */
  tapTime: z.string().datetime(),
  /** 顾客随后选择的能力入口。 */
  actionSelected: z.string().nullable(),
  /** 顾客主动选择的标签。 */
  tagsSelected: z.array(z.string()),
  /** 顾客评分，未评分时为空。 */
  score: z.number().int().min(1).max(5).nullable(),
  /** A1 是否完成。 */
  taskCompleted: z.boolean(),
  /** 顾客离开前所在页面，仅用于 Demo 追踪。 */
  dropoffScreen: z.string().nullable(),
});

/** 匿名 NFC 触碰事件类型。 */
export type TapEvent = z.infer<typeof TapEventSchema>;

/** 保留历史演示数据的反馈记录。 */
export const ReviewFeedbackSchema = z.object({
  /** 反馈稳定标识。 */
  feedbackId: z.string().uuid(),
  /** 来源触碰事件。 */
  tapEventId: z.string().uuid(),
  /** 反馈所属商户。 */
  merchantId: z.string().min(1),
  /** 顾客评分。 */
  score: z.number().int().min(1).max(5),
  /** 顾客选择的项目。 */
  itemId: z.string().nullable(),
  /** 顾客选择的标准体验标签。 */
  tagIds: z.array(z.string()),
  /** 顾客确认的反馈内容。 */
  text: z.string().min(1),
  /** 公开草稿或内部反馈状态。 */
  status: ReviewFeedbackStatusSchema,
  /** 反馈创建时间。 */
  createdAt: z.string().datetime(),
  /** 顾客主动确认公开草稿的时间。 */
  confirmedAt: z.string().datetime().nullable(),
});

/** 顾客反馈数据类型。 */
export type ReviewFeedback = z.infer<typeof ReviewFeedbackSchema>;
