/** B2 评价回复的任务、对话与门店偏好契约；真实反馈与模拟场景使用不同来源。 */
import { z } from "zod";
const key = z.string().trim().min(1).max(120);
const note = z.string().trim().max(4000);
const revision = z.number().int().positive();
/** 旧版自动插入的起草指令只保存在历史记录中，不再作为商家要求传给模型。 */
export const LEGACY_B2_DRAFT_REQUEST = "请结合这条评价、门店资料和我补充的情况起草回复。如果缺少会影响承诺的关键信息，请具体询问；能够先起草的部分请先给出。";
/** 工作方式：处理真实内部反馈，或仅用于练习的模拟场景。 */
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
  /** 本轮确有必要的短说明；旧版助手审计自述不会自动映射到此字段。 */
  replyNote?: string;
  analysis: B2Analysis | null; questions: string[]; messages: B2Message[]; revision: number;
  run: B2Run | null; runError: string | null; createdAt: string; updatedAt: string;
}
/** 列表使用最小门店资料；所有实际读取仍在服务端核对经营者归属。 */
export interface B2ShopOption { id: string; name: string; categoryLabel: string; }
export interface B2Workspace {
  shops: B2ShopOption[]; currentShop: B2ShopOption | null; feedbacks: B2Review[];
  tasks: B2Task[]; preferences: B2Preferences;
}
export const b2CreateTaskSchema = z.discriminatedUnion("mode", [
  z.object({ shopId: key, mode: z.literal("feedback"), feedbackId: key }).strict(),
  z.object({
    shopId: key, mode: z.literal("rehearsal"),
    scenario: z.object({
      text: z.string().trim().min(3).max(4000), score: z.number().int().min(1).max(5).nullable(),
      verifiedFacts: note.default(""), authorizedActions: note.default(""), completedActions: note.default(""),
    }).strict(),
  }).strict(),
]);
export type B2CreateTaskInput = z.infer<typeof b2CreateTaskSchema>;
/** 所有修改带上当前任务版本；服务器拒绝覆盖较新的商家编辑。 */
export const b2TaskPatchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save_draft"), revision, draft: z.string().trim().max(4000) }).strict(),
  z.object({ action: z.literal("save_facts"), revision, facts: b2FactsSchema }).strict(),
  z.object({ action: z.literal("confirm"), revision, draftVersion: z.number().int().positive() }).strict(),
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
export const EMPTY_B2_PREFERENCES: B2Preferences = { voice: "", policy: "", contact: "", examples: [], version: 0 };
export const EMPTY_B2_FACTS: B2Facts = { verifiedFacts: "", authorizedActions: "", completedActions: "" };
