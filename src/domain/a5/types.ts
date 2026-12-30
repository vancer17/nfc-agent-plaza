/** 碰卡 AI 店长的发布资料、顾客可见投影和通话契约。行业称呼只能由本店资料提供。 */
import { z } from "zod";
import { SHOP_CATALOG_LIMITS, SHOP_ENTRY_LIMITS } from "@/domain/shops";

const id = z.string().trim().min(1).max(160);
const amount = z.number().int().positive().max(100_000_000);
const unit = z.string().trim().min(1).max(16);
const priceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("free") }).strict(),
  z.object({ kind: z.literal("negotiable") }).strict(),
  z.object({ kind: z.literal("fixed"), fen: amount, unit }).strict(),
  z.object({ kind: z.literal("from"), fen: amount, unit }).strict(),
  z.object({ kind: z.literal("range"), fen: amount, maxFen: amount, unit }).strict(),
]).refine(
  /** 价格区间的上限不能低于下限。 */
  price => price.kind !== "range" || price.maxFen >= price.fen, "请检查价格范围。",
);

/** 商家确认的项目报价，未公开费用与明确免费分开表示。 */
export type A5Price = z.infer<typeof priceSchema>;

/** 只允许引用本店已有项目。说明为单独授权的公开文案，不能自动拷贝内部描述。 */
export const profileSchema = z.object({
  showAddress: z.boolean(),
  showHours: z.boolean(),
  introduction: z.string().trim().max(1000),
  guidance: z.string().trim().max(1000),
  allowSelection: z.boolean(),
  faqs: z.array(z.object({
    question: z.string().trim().min(1).max(120), answer: z.string().trim().min(1).max(500),
  }).strict()).max(30),
  points: z.array(z.object({ pointId: id, detail: z.string().trim().max(500) }).strict()).max(SHOP_ENTRY_LIMITS.maxPoints),
  items: z.array(z.object({ id, detail: z.string().trim().max(500), price: priceSchema }).strict()).max(SHOP_CATALOG_LIMITS.items),
}).strict();

/** 工作台草稿和发布表单。guidance 为顾客可见的使用指南。 */
export type A5Profile = z.infer<typeof profileSchema>;

/** 工作台的编辑依据，revision 作为乐观并发版本。 */
export interface A5Settings {
  profile: A5Profile;
  revision: number;
  published: boolean;
  hasChanges: boolean;
  shopVersion: number;
}

/** 仅展示本次公开项目，图片经过门店可见性过滤。 */
export interface A5Item {
  id: string;
  name: string;
  typeLabel: string;
  detail: string;
  price: A5Price;
  imageUrl?: string;
}

/** 当前顾客能查询的门店和点位资料。 */
export interface A5Store {
  shopId: string;
  name: string;
  address: string;
  hours: string;
  pointLabel: string;
  pointDetail: string;
  introduction: string;
  guidance: string;
  allowSelection: boolean;
  faqs: A5Profile["faqs"];
  items: A5Item[];
}

/** 顾客入口仅接受卡号，草稿预览单独校验经营者身份。 */
export const entrySchema = z.union([
  z.object({cardId: id}).strict(),
  z.object({preview: z.object({shopId: id, pointId: z.string().max(160), profile: profileSchema}).strict()}).strict(),
]);

/** 接通通话的请求。 */
export type A5Entry = z.infer<typeof entrySchema>;

/** 通话初始状态。 */
export interface A5Call {
  callId: string;
  store: A5Store;
  voiceEnabled: boolean;
}

/** 意向项仅按 ID 与数量提交，服务端根据已授权定价试算。 */
export const choiceSchema = z.object({id, quantity: z.number().int().min(1).max(99)}).strict();

/** 顾客可见的意向项。 */
export type A5Choice = z.infer<typeof choiceSchema>;

/** 试算中的已知费用和不计入部分。无已知费用时为 null。 */
export interface A5Estimate {
  knownFen: number | null;
  pendingIds: string[];
}

/** 文字输入、直接编辑数量和主动出示摘要使用同一个轮次序列。 */
export const actionSchema = z.discriminatedUnion("kind", [
  z.object({kind: z.literal("ask"), text: z.string().trim().min(1).max(800)}).strict(),
  z.object({kind: z.literal("set"), id, quantity: z.number().int().min(0).max(99)}).strict(),
  z.object({kind: z.literal("summary")}).strict(),
]);

/** 通话中的顾客动作，set 数量为 0 时移除。 */
export type A5Action = z.infer<typeof actionSchema>;

/** 最近已提交的回答。summary 仅在本轮出示时有值。 */
export interface A5Reply {
  turn: number;
  reply: string;
  itemIds: string[];
  selection: A5Choice[];
  estimate: A5Estimate;
  summary: string | null;
}
