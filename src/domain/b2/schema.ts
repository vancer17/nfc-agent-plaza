/** B2 评价回复的任务、对话与门店偏好契约；仅接收真实反馈，保留历史任务结构。 */
import { z } from "zod";
const key = z.string().trim().min(1).max(120);
const note = z.string().trim().max(4000);
const revision = z.number().int().positive();
/** 旧版自动插入的起草指令只保存在历史记录中，不再作为商家要求传给模型。 */
export const LEGACY_B2_DRAFT_REQUEST = "请结合这条评价、门店资料和我补充的情况起草回复。如果缺少会影响承诺的关键信息，请具体询问；能够先起草的部分请先给出。";
/** 持久化来源。旧版预演值仅供识别并排除存量数据。 */
export type B2Mode = "feedback" | "rehearsal";
/** 处理进展由商家登记，草稿生成和复制均不代表问题解决。 */
export type B2HandlingStatus = "pending" | "in_progress" | "resolved";
/** 保存事件资料；旧版动作授权仅兼容历史记录，不再作为生成能力开关。 */
export const b2FactsSchema = z.object({
  verifiedFacts: note,
  /** 历史字段；当前回复生成不读取动作授权。 */
  authorizedActions: note,
  completedActions: note,
}).strict();
export type B2Facts = z.infer<typeof b2FactsSchema>;
/** 可供模型使用的门店回复偏好，不改变门店公开配置。 */
export const b2PreferencesInputSchema = z.object({
  /** 旧设置或旧客户端省略时沿用已保存的选择，未设置时仅自动处理新增反馈。 */
  autoDraft: z.boolean().optional(),
  voice: z.string().trim().max(1200),
  policy: z.string().trim().max(4000),
  contact: z.string().trim().max(300),
  examples: z.array(z.string().trim().min(1).max(1500)).max(8),
}).strict();
export type B2PreferencesInput = z.infer<typeof b2PreferencesInputSchema>;
export interface B2Preferences extends B2PreferencesInput { version: number; }
/** 原文是顾客陈述或预演材料，不自动成为已核实事件事实。 */
export interface B2Review {
  id: string; shopId: string; shopName: string;
  sourceKind: "internal_feedback" | "rehearsal";
  sourceLabel: string; text: string; score: number | null;
  submitted: string | null; pointLabel: string; itemName: string | null;
}
/** 内部分析只保存简明结果和依据，正式回复独立编辑。 */
export const b2AnalysisSchema = z.object({
  summary: z.string().trim().max(1200),
  topics: z.array(z.object({
    name: z.string().trim().min(1).max(80),
    sentiment: z.enum(["positive", "negative", "mixed", "neutral"]),
    evidence: z.string().trim().max(1000),
  }).strict()).max(12),
  usedSources: z.array(z.string().trim().max(300)).max(16),
  missingFacts: z.array(z.string().trim().max(500)).max(8),
  suggestedActions: z.array(z.string().trim().max(500)).max(8),
  needsHuman: z.boolean(),
}).strict();
export type B2Analysis = z.infer<typeof b2AnalysisSchema>;
/** 正常起草和改写必须交付完整正文；说明和分析可省略，附带问题不阻塞使用。 */
export const b2GenerationResultSchema = z.object({
  message: z.string().trim().max(4000).default(""),
  draft: z.string().trim().min(1).max(4000),
  analysis: b2AnalysisSchema.nullable().default(null),
  questions: z.array(z.string().trim().min(1).max(600)).max(1).default([]),
}).strict();
export type B2GenerationResult = z.infer<typeof b2GenerationResultSchema>;
export interface B2Message {
  id: string; role: "user" | "assistant"; kind: "message" | "error"; content: string; createdAt: string;
}
export interface B2Run { id: string; startedAt: string; }
/** revision 管理并发，draftVersion 标记正文版本；旧批准字段仅用于历史兼容。 */
export interface B2Task {
  id: string; shopId: string; mode: B2Mode; title: string; review: B2Review; facts: B2Facts;
  draft: string; draftVersion: number; approvedVersion: number | null; approvedAt: string | null;
  copiedAt: string | null; manuallyRepliedAt: string | null; handlingStatus: B2HandlingStatus; handlingNote: string;
  /** 复制及人工回复对应的正文版本，修改新稿不清除已发生的业务记录。 */
  copiedDraftVersion?: number | null; repliedDraftVersion?: number | null; repliedDraft?: string;
  /** 审核决定对应当时的正文，独立于复制、实际回复和业务进展。 */
  decision?: { kind: "adopt" | "skip"; at: string; draftVersion: number; draft: string } | null;
  /** 持久化自动任务，领取后 nextAt 为可恢复时间，取消和终态均清空。 */
  automation?: { attempts: number; nextAt: number } | null;
  /** 本轮确有必要的短说明；旧版助手审计自述不会自动映射到此字段。 */
  replyNote?: string;
  analysis: B2Analysis | null; questions: string[]; messages: B2Message[]; revision: number;
  run: B2Run | null; runError: string | null; createdAt: string; updatedAt: string;
}
/** 列表使用最小门店资料；所有实际读取仍在服务端核对经营者归属。 */
export interface B2ShopOption { id: string; name: string; categoryLabel: string; }
/** 按当前门店反馈分页，任务与反馈按稳定标识关联。 */
export interface B2Workspace {
  page: number; total: number; pendingCount: number; historyCount: number;
  shops: B2ShopOption[]; currentShop: B2ShopOption | null; feedbacks: B2Review[];
  tasks: B2Task[]; preferences: B2Preferences;
}
/** 前台手动起草仅允许引用真实内部反馈。 */
export const b2CreateTaskSchema = z.object({ shopId: key, mode: z.literal("feedback"), feedbackId: key }).strict();
export type B2CreateTaskInput = z.infer<typeof b2CreateTaskSchema>;
/** 所有修改带上当前任务版本；服务器拒绝覆盖较新的商家编辑。 */
export const b2TaskPatchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save_draft"), revision, draft: z.string().trim().max(4000) }).strict(),
  z.object({ action: z.literal("save_facts"), revision, facts: b2FactsSchema }).strict(),
  z.object({ action: z.literal("copied"), revision, draftVersion: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("mark_replied"), revision, draftVersion: z.number().int().positive() }).strict(),
  z.object({
    action: z.literal("set_handling"), revision,
    handlingStatus: z.enum(["pending", "in_progress", "resolved"]), handlingNote: note,
  }).strict(),
  z.object({ action: z.literal("cancel_run"), revision }).strict(),
]);
export type B2TaskPatch = z.infer<typeof b2TaskPatchSchema>;
export const b2SendMessageSchema = z.object({
  revision, message: z.string().trim().min(1).max(4000),
}).strict();
export const b2SavePreferencesSchema = b2PreferencesInputSchema.partial({ policy: true, contact: true }).extend({
  shopId: key, version: z.number().int().nonnegative(),
}).strict();
/** 未设置偏好时采用简洁自然的默认语气，业务规则保持空值。 */
export const EMPTY_B2_PREFERENCES: B2Preferences = { autoDraft: true, voice: "", policy: "", contact: "", examples: [], version: 0 };
export const EMPTY_B2_FACTS: B2Facts = { verifiedFacts: "", authorizedActions: "", completedActions: "" };

/** 选择不得跨页，每项携带商家核对过的任务及草稿版本。 */
export const B2_PAGE_SIZE = 20;
/** 详情允许单独处理需核实反馈，批量操作由服务端重新校验资格。 */
export const b2ReviewSchema = z.object({
  shopId: key,
  action: z.enum(["adopt", "skip", "reopen"]),
  scope: z.enum(["single", "batch"]),
  items: z.array(z.object({ id: key, revision, draftVersion: z.number().int().nonnegative() }).strict()).min(1).max(B2_PAGE_SIZE),
}).strict().refine(/** 避免重复提交同一任务或利用单条操作批量处理。 */ ({ items, scope }): boolean =>
  (scope === "batch" || items.length === 1) && new Set(items.map(/** 按稳定编号去重。 */ item => item.id)).size === items.length);
/** 审核或撤销同一门店的一组反馈。 */
export type B2ReviewInput = z.infer<typeof b2ReviewSchema>;
/** 回复列表及顾客反馈入口共享状态，问题进展保持独立。 */
export type B2Status = "pending" | "queued" | "running" | "failed" | "ready" | "adopted" | "skipped" | "replied";

/** 从持久化事件推导业务状态，实际回复优先，不将复制或旧确认视为回复。 */
export function b2Status(task?: B2Task): B2Status {
  if (!task) return "pending";
  if (task.manuallyRepliedAt) return "replied";
  if (task.decision) return task.decision.kind === "adopt" ? "adopted" : "skipped";
  if (task.run) return "running";
  if (task.automation) return "queued";
  if (task.runError) return "failed";
  return task.draft.trim() ? "ready" : "pending";
}

/** 用确定性规则兜底识别敏感原文与承诺，模型的核实标记可以追加限制。 */
export function b2ReviewFlag(task: B2Task): string {
  const text = (task.review.text + " " + task.draft).normalize("NFKC").replace(/\s+/gu, "");
  if (/重复(?:收费|扣|支付|付款)|多扣|多收|扣.{0,5}(?:两|二|2|多)(?:次|笔|遍|份)|(?:两|二|2)笔(?:款|扣|钱|支付)|(?:扫|收|付|支付).{0,4}(?:两|二|2)次|退(?:钱|款|费)|赔偿|赔付|索赔|补偿|免单/u.test(text)) return "需核实款项";
  if (/安全|食物中毒|过敏|腹泻|拉肚子|呕吐|上吐下泻|吃出|变质|发霉|过期|异物|虫子|蟑螂|老鼠|受伤|摔伤|烫伤|划伤|流血|急诊|送医|住院/u.test(text)) return "需核实安全问题";
  if (/威胁|辱骂|骂人|打人|动手|冲突|歧视|骚扰|报警|报案|起诉|人身攻击|恐吓|暴力|殴打/u.test(text)) return "需核实纠纷";
  if (/保证|承诺|赠送|送券|优惠券|一定会|绝不再|已(?:经)?.{0,8}(?:调查|核实|查明|处罚|整改|培训|处理完|联系您|联系你|解决)|经(?:过)?核实/u.test(task.draft)) return "需核实承诺";
  if (task.analysis?.needsHuman || task.questions?.length) return "需人工核实";
  return "";
}

/** 只对非敏感、有完整待确认稿的真实任务开放批量审核。 */
export function b2CanBatch(task: B2Task): boolean {
  return task.mode === "feedback" && task.review.sourceKind === "internal_feedback" &&
    b2Status(task) === "ready" && !b2ReviewFlag(task);
}
