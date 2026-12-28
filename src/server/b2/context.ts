/**
 * B2 写作材料和只读查询契约。仓储绑定本轮身份与读权限，模型只收到白名单内的业务字段。
 * 本模块不依赖模型 SDK 或数据库连接。
 */
import "server-only";
import { z } from "zod";
import {
  b2MerchantMessages, b2PlatformSchema, b2RequestMessage, type B2Message, type B2Request,
  type B2Review, type B2Shortcut, type B2Task,
} from "@/domain/b2/schema";
import { RequestError } from "@/server/request";

/** 一轮最多参考四条口吻样例，商家选择和历史快照共用额度。 */
export const B2_EXAMPLE_LIMIT = 4;
/** 单次项目查询按配置顺序返回的上限。 */
export const B2_STORE_ITEM_LIMIT = 12;
/** 一次比较只查看当前原评以外最近的有评分店内记录。 */
export const B2_FEEDBACK_WINDOW = 30;
/** 每条命中的原文只取有限片段，按 SQLite 字符位置计算。 */
export const B2_FEEDBACK_EXCERPT = 120;
/** 预留原评、原稿、商家输入和各项事实的完整空间，长对话只使用剩余字节。 */
const MATERIAL_BYTES = 96 * 1024;
/** 与已有讨论上限一致，本轮输入也计入。 */
const MESSAGE_LIMIT = 24;
/** 门店项目与同店反馈共用短词范围，反馈另要求至少一词。 */
const terms = z.array(z.string().trim().min(1).max(40)).max(5);
const storeFields = z.enum([
  /** 门店名称、类别、介绍与地址。 */
  "profile",
  /** 营业时间。 */
  "hours",
  /** 按需匹配的项目名称与说明。 */
  "items",
]);

/** SDK 和仓储共用公开配置的字段白名单，任何入口均不能借此查询历史回复偏好。 */
export const storeQuerySchema = z.strictObject({
  fields: z.array(storeFields).min(1).max(storeFields.options.length).refine(
    /** 禁止重复字段占用查询额度。 */ (fields: string[]): boolean => new Set(fields).size === fields.length,
  ).meta({ uniqueItems: true }).describe("profile 简介和地址，hours 营业时间，items 项目。"),
  terms: terms.optional().describe("仅筛选名称或介绍包含任一短词的项目。省略则不限。"),
});
/** 已通过字段许可校验的单次门店查询。 */
export type StoreQuery = z.infer<typeof storeQuerySchema>;

/** 商家配置的公开信息，不传门店编号、配置版本、点位或媒体地址。 */
export interface StoreContext {
  profile?: { name: string; category: string; description: string; address: string };
  hours?: string;
  items?: { name: string; description: string }[];
  /** 查询项目时提供，表示仍有符合相同筛选条件的项目未返回。 */
  hasMoreItems?: boolean;
}

/** 口吻工具只接受样例数。 */
export const examplesQuerySchema = z.strictObject({ limit: z.number().int().min(1).max(B2_EXAMPLE_LIMIT) });
/** 从口吻工具契约派生的仓储参数。 */
export type ExamplesQuery = z.infer<typeof examplesQuerySchema>;
/** 口吻样例仅保留来源类别和当时的正文，禁止带入其他顾客原评。 */
export type ReplyExample = {
  source: "merchant" | "replied" | "approved";
  text: string;
};

/** 相关反馈只提供有限的短词检索，不能空查或要求返回全量。 */
export const feedbackQuerySchema = z.strictObject({
  terms: terms.min(1).describe("字面匹配任一短词，每条记录只计一次。"),
  limit: z.number().int().min(1).max(5).describe("只限制返回的片段数。"),
});
/** 从同店反馈检索契约派生的仓储参数。 */
export type FeedbackQuery = z.infer<typeof feedbackQuerySchema>;

/** 一次同店查询的独立快照，计数单位为反馈记录，片段只用于起草。 */
export interface FeedbackResult {
  /** 排除当前原评后实际查看的记录数。 */
  scanned: number;
  /** 至少命中一个短词的记录数。 */
  matched: number;
  /** 实际返回的片段数。 */
  returned: number;
  /** 命中但未返回的记录是否存在。 */
  hasMore: boolean;
  /** 任意一端省略原文时标为截断。 */
  excerpts: { text: string; truncated: boolean }[];
}

/** 起草与审校共用事件依据。商家原话、快捷操作和旧稿各自独立。 */
export interface B2ReplyMaterials {
  review: Pick<B2Review, "sourceKind" | "sourceLabel" | "text" | "score" | "itemName" | "contentKind">;
  facts: { verifiedFacts?: string; completedActions?: string };
  handlingRecord: { status: B2Task["handlingStatus"]; note?: string };
  merchantConversation: {
    action: B2Request["action"];
    history: string[];
    currentInput?: string;
    shortcut?: B2Shortcut;
  };
  originalDraft?: string;
  voice: string;
  /** 仅表示指定样例是否存在，不推断本店历史回复是否可用。 */
  hasMerchantExamples: boolean;
}

/** 应用持有租约和读取函数，工具不可指定店铺、来源、原评编号或执行身份。 */
export interface B2GenerationInput {
  materials: B2ReplyMaterials;
  runId: string;
  signal?: AbortSignal;
  /** 每次模型出站前复核当前运行、原评绑定和所用资料。 */
  isActive(): boolean;
  /** 仓储独立校验外部参数，仅返回明确选择的公开字段。 */
  readStore(query: unknown): StoreContext;
  /** 先取商家指定样例，余量才从同源历史补充。 */
  readExamples(query: ExamplesQuery): ReplyExample[];
  /** 仅手动提交本轮原话的店内反馈具有此权限。 */
  findRelatedFeedback?: (query: FeedbackQuery) => FeedbackResult;
}

/** 核对来源和本轮原话引用，按同一个快照为两阶段提供最小材料。 */
export function replyMaterials(
  task: B2Task, preferences: Pick<B2ReplyMaterials, "voice" | "hasMerchantExamples">,
): B2ReplyMaterials {
  const { review, request } = task;
  if (task.shopId !== review.shopId) throw new RequestError(403, "评价与当前门店不匹配。");
  const { sourceKind, sourceLabel, text, score, itemName, contentKind } = review;
  const rated = score !== null && Number.isInteger(score) && score >= 1 && score <= 5;
  const platform = sourceKind === "platform_review" && b2PlatformSchema.safeParse(review.platform).success;
  if (task.mode !== "feedback" || !(platform ? rated || score === null : sourceKind === "internal_feedback" && rated)) {
    throw new RequestError(422, "只可为本店真实的内部反馈或平台评价起草回复。");
  }
  const current = b2RequestMessage(task);
  const messages = b2MerchantMessages(task);
  const end = current ? messages.indexOf(current) : messages.length;
  if (request && "messageId" in request && (!current || end < 0)) {
    throw new RequestError(409, "找不到本次改写的商家输入，请重新提交。");
  }
  const history: string[] = [];
  const materials: B2ReplyMaterials = {
    review: { sourceKind, sourceLabel, text, score, itemName, contentKind },
    facts: { verifiedFacts: task.facts.verifiedFacts || undefined, completedActions: task.facts.completedActions || undefined },
    handlingRecord: { status: task.handlingStatus, note: task.handlingNote || undefined },
    merchantConversation: {
      action: request?.action ?? "draft", currentInput: current?.content, history,
      shortcut: request && "shortcut" in request ? request.shortcut : undefined,
    },
    originalDraft: task.draft || undefined, voice: preferences.voice, hasMerchantExamples: preferences.hasMerchantExamples,
  };
  let available = MATERIAL_BYTES - Buffer.byteLength(JSON.stringify(materials));
  if (available < 0) throw new RequestError(422, "本次资料过长，已保留原稿和补充，请精简后再生成。");
  const start = Math.max(0, end - MESSAGE_LIMIT + Number(!!current));
  for (let index = end - 1; index >= start; index--) {
    const entry: B2Message = messages[index];
    available -= Buffer.byteLength(JSON.stringify(entry.content)) + Number(history.length > 0);
    if (available < 0) break;
    history.unshift(entry.content);
  }
  return materials;
}
