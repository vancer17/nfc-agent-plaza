/** B2 评价回复的任务、对话与门店偏好契约；仅接收真实反馈，保留历史任务结构。 */
import { z } from "zod";
import type { FeedbackKind } from "@/domain/a1/feedback-kind";
const key = z.string().trim().min(1).max(120);
const note = z.string().trim().max(4000);
const revision = z.number().int().positive();
/** 旧页面和无来源标记的存量记录用过的完整指令，最后一条相关记录退役后删除。 */
const legacyDrafts = new Set([
  /** 旧版补问式起草。 */
  "请结合这条评价、门店资料和我补充的情况起草回复。如果缺少会影响承诺的关键信息，请具体询问；能够先起草的部分请先给出。",
  /** 旧版直接起草。 */
  "请根据这条评价直接写一段自然、可使用的商家回复。已有信息足够回应的部分先完整写好，不需要补充原因或处理记录。",
]);
/** 存量重试按钮未携带原请求编号，不能反推商家想重试哪一次。 */
const legacyRetry = "请重试上一条尚未完成的回复请求，沿用已有资料和当前草稿。";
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
/** 门店回复偏好。模型仅可使用语气和指定样例，不改变门店公开配置。 */
export const b2PreferencesInputSchema = z.object({
  /** 旧设置或旧客户端省略时沿用已保存的选择，未设置时仅自动处理新增反馈。 */
  autoDraft: z.boolean().optional(),
  autoScores: z.array(z.number().int().min(1).max(5)).max(5)
    .refine(scores => new Set(scores).size === scores.length).optional(),
  autoComplaints: z.boolean().optional(),
  voice: z.string().trim().max(1200),
  /** 历史处置政策随偏好保存，不进入生成材料。 */
  policy: z.string().trim().max(4000),
  /** 存量联系渠道随偏好保存，不接受工具查询。 */
  contact: z.string().trim().max(300),
  examples: z.array(z.string().trim().min(1).max(1500)).max(8),
}).strict();
export type B2PreferencesInput = z.infer<typeof b2PreferencesInputSchema>;
export interface B2Preferences extends B2PreferencesInput { version: number; }
/** 只保存商家确认的真实原评，平台门店和原评编号均保留为字符串。 */
export const b2PlatformSchema = z.enum(["dianping", "meituan", "douyin", "xiaohongshu"]);
export const b2ImportRowSchema = z.object({
  platform: b2PlatformSchema,
  platformShopId: z.string().trim().min(1).max(160).optional(),
  platformReviewId: z.string().trim().min(1).max(160).optional(),
  rowKey: z.string().trim().min(1).max(160).optional(),
  originalUrl: z.url({ protocol: /^https$/ }).max(2048).optional(),
  text: z.string().trim().min(1).max(4000),
  score: z.number().int().min(1).max(5).nullable(),
  submitted: z.string().max(64).refine(value => Number.isFinite(Date.parse(value))).nullish(),
}).strict();
export type B2ImportRow = z.infer<typeof b2ImportRowSchema>;
/** 单星级与逗号分隔的多选参数共用同一组合法值，none 只表示无评分。 */
const filterScore = z.enum(["1", "2", "3", "4", "5", "none"]);
const filterScores = z.string().refine(value => {
  const scores = value.split(",");
  return scores.length <= filterScore.options.length && new Set(scores).size === scores.length &&
    scores.every(score => filterScore.safeParse(score).success);
});
/** 待处理页可跟随本店偏好、查看范围外待审核稿、指定星级或定位一次导入。旧客户端不传范围时仍返回全部。 */
export const b2FiltersSchema = z.object({
  scope: z.enum(["auto", "outside"]).optional(),
  importId: z.uuid().optional(),
  source: z.union([b2PlatformSchema, z.literal("internal_feedback")]).optional(),
  score: filterScore.optional(),
  /** 主动清空时没有匹配项，省略筛选参数仍表示全部。 */
  scores: z.union([z.literal("empty"), filterScores]).optional(),
  /** busy 对应列表中合并的起草中，旧客户端仍可分别请求排队与运行中的记录。 */
  status: z.enum(["pending", "queued", "running", "busy", "failed", "ready", "adopted", "skipped", "replied"]).optional(),
  days: z.enum(["1", "7", "30"]).optional(),
  priority: z.literal("attention").optional(),
}).strict().refine(({ scope, importId, score, scores }) => [scope, importId, score, scores].filter(Boolean).length <= 1);
export type B2Filters = z.infer<typeof b2FiltersSchema>;
/** 原文是顾客陈述或预演材料，不自动成为已核实事件事实。 */
export interface B2Review extends Partial<Pick<B2ImportRow, "platform" | "platformShopId" | "platformReviewId" | "originalUrl">> {
  id: string; shopId: string; shopName: string;
  sourceKind: "internal_feedback" | "platform_review" | "rehearsal";
  sourceLabel: string; text: string; score: number | null; contentKind?: FeedbackKind;
  /** 平台缺少评价时间时展示导入时刻。日期字符串只表示门店日，不能推断钟点。 */
  importedAt?: string;
  submitted: string | null; pointLabel: string; itemName: string | null;
}
/** 存量任务保留完整分析。新稿仅在需要人工核实时沿用此结构，其余分析内容留空。 */
export interface B2Analysis {
  summary: string;
  topics: { name: string; sentiment: "positive" | "negative" | "mixed" | "neutral"; evidence: string }[];
  usedSources: string[];
  missingFacts: string[];
  suggestedActions: string[];
  needsHuman: boolean;
}
/** 新商家输入明确标注来源，和旧页面写入的按钮文案区分。 */
export interface B2Message {
  id: string; role: "user" | "assistant"; kind: "message" | "error"; content: string; createdAt: string;
  source?: "merchant";
}
/** 一次执行使用独立租约，同一逻辑请求重试时也要换发。 */
export interface B2Run { id: string; startedAt: string; }
/** 快捷要求由稳定动作码传递，界面和模型分别按用途表达。 */
export const b2ShortcutSchema = z.enum([
  /** 缩短正文。 */
  "shorten",
  /** 更换表达。 */
  "rephrase",
]);
/** 可用快捷动作码。 */
export type B2Shortcut = z.infer<typeof b2ShortcutSchema>;
const draftAction = z.strictObject({ action: z.literal("draft") });
const reviseAction = z.strictObject({ action: z.literal("revise") });
const shortcutAction = reviseAction.extend({ shortcut: b2ShortcutSchema });
/** 运行中或可重试的逻辑请求，只引用本任务里的商家原话。 */
export const b2RequestSchema = z.union([
  draftAction.extend({ id: z.uuid() }),
  reviseAction.extend({ id: z.uuid(), messageId: z.uuid() }),
  shortcutAction.extend({ id: z.uuid() }),
]);
/** 服务端签发的请求凭证，不接受客户端提供的消息引用。 */
export type B2Request = z.infer<typeof b2RequestSchema>;
/** 审校依据引用的公开配置组，与资料工具共用白名单。 */
const b2StoreFieldSchema = z.enum([
  /** 门店名称、类别、介绍与地址。 */
  "profile",
  /** 营业时间。 */
  "hours",
  /** 按需匹配的项目名称与说明。 */
  "items",
]);
/** 实际查询过的公开配置组。 */
export type B2StoreField = z.infer<typeof b2StoreFieldSchema>;

/** 工具选择与落库依据均只接受不重复的配置组，空数组表示未使用门店配置。 */
export const b2StoreFieldsSchema = z.array(b2StoreFieldSchema).max(b2StoreFieldSchema.options.length).refine(
  /** 每个配置组只记录一次。 */ (fields: B2StoreField[]): boolean => new Set(fields).size === fields.length,
);
/** 只认可完整的服务端审校记录，缺失资料组时无法随来源更新撤销。 */
export const b2ReviewedDraftSchema = z.strictObject({
  draftVersion: z.number().int().positive(), revision, fields: b2StoreFieldsSchema,
});

/** revision 管理并发，draftVersion 标记正文版本；旧批准字段仅用于历史兼容。 */
export interface B2Task {
  id: string; shopId: string; mode: B2Mode; title: string; review: B2Review; facts: B2Facts;
  draft: string; draftVersion: number; approvedVersion: number | null; approvedAt: string | null;
  /** 审校对应的正文及最后一次保留该依据的写入版本。只记录所用公开配置组，不保存查询词或内容。 */
  reviewedDraft?: z.infer<typeof b2ReviewedDraftSchema> | null;
  copiedAt: string | null; manuallyRepliedAt: string | null; handlingStatus: B2HandlingStatus; handlingNote: string;
  /** 复制及人工回复对应的正文版本，修改新稿不清除已发生的业务记录。 */
  copiedDraftVersion?: number | null; repliedDraftVersion?: number | null; repliedDraft?: string;
  /** 审核决定对应当时的正文，独立于复制、实际回复和业务进展。 */
  decision?: { kind: "adopt" | "skip"; at: string; draftVersion: number; draft: string } | null;
  /** 后台起草租约。有 batchId 表示商家主动请求，旧任务或未指定批次时遵循自动起草偏好。 */
  automation?: { attempts: number; nextAt: number; batchId?: string } | null;
  /** 本轮确有必要的短说明；旧版助手审计自述不会自动映射到此字段。 */
  replyNote?: string;
  /** 旧补问与核实标记仍限制批量操作，成功交付的新稿不再写入补问。 */
  analysis: B2Analysis | null; questions: string[];
  messages: B2Message[]; revision: number;
  /** 自动任务与旧任务没有详情请求，成功、取消或被编辑取代后清除。 */
  request?: B2Request | null;
  /** 疑似投诉曾起草失败，保留到成功交付。解决期间隐藏，独立于模型核实标记。 */
  failedComplaint?: true;
  run: B2Run | null; runError: string | null; createdAt: string; updatedAt: string;
}
/** 列表、详情与复制共用登记时的正文。旧任务由仓储补齐快照，缺失时不能用新稿代替。 */
export function b2ArchivedDraft(task: B2Task): string {
  if (task.manuallyRepliedAt) return task.repliedDraft ?? "";
  return task.decision?.draft ?? task.draft;
}

/** 详情与生成器共用原话读取口径，仅对无来源历史过滤已知的完整按钮模板。 */
export function b2MerchantMessages(task: B2Task): B2Message[] {
  return task.messages.filter(/** 新输入允许与任何旧文案相同。 */ (message: B2Message): boolean =>
    message.role === "user" && message.kind === "message" &&
    (message.source === "merchant" || (!legacyDrafts.has(message.content) && message.content !== legacyRetry)));
}

/** 从同一任务解析本轮输入，缺失时绝不以最后一句历史代替。 */
export function b2RequestMessage(task: B2Task): B2Message | undefined {
  const request = task.request;
  if (!request || !("messageId" in request)) return undefined;
  return task.messages.find(/** 仅新契约产生带引用的真实商家消息。 */ (entry: B2Message): boolean =>
    entry.id === request.messageId && entry.role === "user" && entry.kind === "message" && entry.source === "merchant");
}
/** 列表使用最小门店资料；所有实际读取仍在服务端核对经营者归属。 */
export interface B2ShopOption { id: string; name: string; categoryLabel: string; }
/** 按当前门店反馈分页，任务与反馈按稳定标识关联。 */
export interface B2Workspace {
  page: number; total: number; pendingCount: number; historyCount: number;
  /** 跨历史和待处理的未解决事项数。旧页面快照可以没有这个字段。 */
  followCount?: number;
  /** null 表示关闭自动起草时展示全部，空数组表示仅按已授权的投诉条件匹配。 */
  effectiveScores?: number[] | null;
  /** 同一时间等筛选条件下，默认星级范围以外已有可审核草稿的评价。 */
  outsideReadyCount?: number;
  shops: B2ShopOption[]; currentShop: B2ShopOption | null; feedbacks: B2Review[];
  tasks: B2Task[]; preferences: B2Preferences;
  /** 独立于当前页筛选，刷新后仍能查看或停止本店未完成的批次。 */
  activeBatches?: B2BatchProgress[];
}
/** 前台手动起草仅接受来自授权门店的真实反馈或平台原评编号。 */
export const b2CreateTaskSchema = z.object({ shopId: key, mode: z.literal("feedback"), feedbackId: key }).strict();
/** 所有修改带上当前任务版本；服务器拒绝覆盖较新的商家编辑。 */
export const b2TaskPatchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save_draft"), revision, draft: z.string().trim().max(4000) }).strict(),
  /** 旧客户端仍可保存原有授权文字。省略时沿用已存内容，不影响实际处理记录。 */
  z.object({ action: z.literal("save_facts"), revision, facts: b2FactsSchema.partial({ authorizedActions: true }) }).strict(),
  z.object({ action: z.literal("copied"), revision, draftVersion: z.number().int().positive() }).strict(),
  z.strictObject({
    action: z.literal("mark_replied"), revision, draftVersion: z.number().int().nonnegative(),
    repliedDraft: note.min(1).optional(),
  }).refine(/** 旧客户端未提供实发原文时必须有对应草稿。 */ ({ draftVersion, repliedDraft }): boolean =>
    draftVersion > 0 || repliedDraft !== undefined, "请填写实际发出的回复。"),
  z.object({
    action: z.literal("set_handling"), revision,
    handlingStatus: z.enum(["pending", "in_progress", "resolved"]), handlingNote: note,
  }).strict(),
  z.object({ action: z.literal("cancel_run"), revision }).strict(),
]);
export type B2TaskPatch = z.infer<typeof b2TaskPatchSchema>;
const merchantInput = z.strictObject({ revision, message: note.min(1) });
/** 详情端每次只提交一种意图。重试只携带目标请求编号，不能替换其内容。 */
export const b2SendMessageSchema = z.union([
  draftAction.extend({ revision }),
  reviseAction.extend(merchantInput.shape),
  shortcutAction.extend({ revision }),
  z.strictObject({ action: z.literal("retry"), revision, requestId: z.uuid() }),
]);
/** 含并发版本的单条起草、改写或重试指令。 */
export type B2SendMessage = z.infer<typeof b2SendMessageSchema>;

/** 仅识别升级前仍打开的详情页，旧页面退出后移除。新版及畸形输入交给仓储的严格契约。 */
export function legacyB2Message(input: unknown): B2SendMessage | "unbound_retry" | undefined {
  if (input && typeof input === "object" && "action" in input) return undefined;
  const legacy = merchantInput.safeParse(input);
  if (!legacy.success) return undefined;
  if (legacy.data.message === legacyRetry) return "unbound_retry";
  return legacyDrafts.has(legacy.data.message)
    ? { action: "draft", revision: legacy.data.revision }
    : { action: "revise", ...legacy.data };
}
export const b2SavePreferencesSchema = b2PreferencesInputSchema.partial({ policy: true, contact: true }).extend({
  shopId: key, version: z.number().int().nonnegative(),
}).strict();
/** 未设置偏好时采用简洁自然的默认语气，业务规则保持空值。 */
export const EMPTY_B2_PREFERENCES: B2Preferences = {
  autoDraft: true, autoScores: [1, 2], autoComplaints: false, voice: "", policy: "", contact: "", examples: [], version: 0,
};
export const EMPTY_B2_FACTS: B2Facts = { verifiedFacts: "", authorizedActions: "", completedActions: "" };

/** 选择不得跨页，每项携带商家核对过的任务及草稿版本。 */
export const B2_PAGE_SIZE = 20;
/** 任务和正文版本均取自商家看到的快照，客户端不能提交审校依据。 */
const taskSnapshot = z.strictObject({ id: key, revision, draftVersion: z.number().int().nonnegative() });
/** 尚无任务时只提交原评编号。 */
const b2BatchItemSchema = z.strictObject({ feedbackId: key, task: taskSnapshot.optional() });
/** 原评选择项，既有任务带上所见版本。 */
export type B2BatchItem = z.infer<typeof b2BatchItemSchema>;
export const b2BatchQuerySchema = z.object({ shopId: key, batchId: z.uuid() }).strict();
/** 明确区分行内决定和勾选决定，不能从选择数量推断。 */
const decisionScope = z.enum([
  /** 商家明确对单条操作。 */
  "single",
  /** 勾选后提交，即使只有一条仍受批量资格限制。 */
  "batch",
]);
/** 两种决定入口共用单条范围约束。 */
function matchesScope({ scope, items }: { scope?: z.infer<typeof decisionScope>; items: unknown[] }): boolean {
  return scope !== "single" || items.length === 1;
}
/** 一次操作只接受当页不同的原评。 */
const batchItems = z.array(b2BatchItemSchema).min(1).max(B2_PAGE_SIZE).refine(
  /** 同一原评在一个事务中只能修改一次。 */ (items: B2BatchItem[]): boolean =>
    new Set(items.map(/** 按原评编号去重。 */ (item: B2BatchItem): string => item.feedbackId)).size === items.length,
);
/** 旧页面未标明范围的跳过按批量校验。 */
export const b2BatchSchema = z.discriminatedUnion("action", [
  z.strictObject({ shopId: key, action: z.literal("draft"), items: batchItems }),
  z.strictObject({ shopId: key, action: z.literal("skip"), scope: decisionScope.optional(), items: batchItems })
    .refine(matchesScope),
  b2BatchQuerySchema.extend({ action: z.literal("cancel") }),
]);
/** 按原评提交的起草、跳过或取消请求。 */
export type B2BatchInput = z.infer<typeof b2BatchSchema>;
/** 完成数按批次内真实执行结果统计。人工接管、已修改或已重试的稿件不能随旧批次重跑。 */
export interface B2BatchProgress {
  batchId: string; total: number; queued: number; running: number; ready: number; failed: number; cancelled: number;
  retryItems?: B2BatchItem[];
}

/** 详情允许单独处理需核实反馈，批量操作由服务端重新校验资格。 */
export const b2ReviewSchema = z.object({
  shopId: key,
  action: z.enum(["adopt", "skip", "reopen"]),
  scope: decisionScope,
  items: z.array(taskSnapshot).min(1).max(B2_PAGE_SIZE).refine(
    /** 一次决定只能包含不同的任务。 */ (items: z.infer<typeof taskSnapshot>[]): boolean =>
      new Set(items.map(/** 按任务编号去重。 */ (item: z.infer<typeof taskSnapshot>): string => item.id)).size === items.length,
  ),
}).strict().refine(matchesScope);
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

/** 原因码供审核和排队使用，中文标签仅在界面展示。 */
const riskLabels = {
  /** 款项争议及利益处置。 */
  payment: "需核实款项",
  /** 食品或人身安全问题。 */
  safety: "需核实安全问题",
  /** 严重纠纷。 */
  dispute: "需核实纠纷",
  /** 回复中的承诺或具体处置。 */
  commitment: "需核实承诺",
  /** 独立审校标记或历史待核实事项。 */
  human_review: "需人工核实",
} as const;

/** 当前阻止批量操作的首要原因。 */
type B2RiskReason = keyof typeof riskLabels;

/** 明确的重复收费或多扣款信号。 */
const chargeDispute = /重复(?:收费|扣|支付|付款)|多扣|多收|扣.{0,5}(?:两|二|2|多)(?:次|笔|遍|份)|(?:两|二|2)笔(?:款|扣|钱|支付)|(?:扫|收|付|支付).{0,4}(?:两|二|2)次/u;
/** 具体险情、身体伤害或食品问题，单独提及安全不代表发生事故。 */
const safetyIncident = /不安全|安全(?:隐患|事故|风险|问题)|危险|食物中毒|过敏|腹泻|拉肚子|呕吐|上吐下泻|吃出.{0,5}(?:头发|玻璃|塑料|石子|钢丝)|变质|发霉|过期|异物|虫子|蟑螂|老鼠|受伤|摔伤|烫伤|划伤|流血|急诊|送医|住院/u;
/** 明确的人身纠纷或报警等升级事件。 */
const seriousDispute = /威胁|辱骂|骂人|打人|动手|冲突|歧视|骚扰|报警|报案|起诉|人身攻击|恐吓|暴力|殴打/u;

/** 每次只归一化一个字段，避免跨原评和回复拼出不存在的词。 */
function normalizeReviewText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, "");
}

/** 仅从顾客原文识别疑似投诉和改进建议，处置名词及草稿风险不触发自动起草。 */
export function b2ComplaintSignal(original: string): boolean {
  const text = normalizeReviewText(original);
  return chargeDispute.test(text) || safetyIncident.test(text) || seriousDispute.test(text) ||
    /投诉|差评|(?:建议|希望).{0,8}(?:改|提升|加强|注意|缩短|增加|加个|减少)|改进|有待|不满|不太好|失望|不好|不行|不推荐|不干净|不新鲜|太差|很差|太慢|有点慢|等.{0,6}(?:太久|太长|好久)|排队久|漏单|弄错|(?:要求|申请|请|拒绝)(?:退钱|退款|退费|赔偿|赔付|补偿)|索赔/u.test(text);
}

/** 分字段核对款项、安全和纠纷，承诺只检查商家稿。审校可以追加核实要求。 */
export function b2ContentRisk(original: string, draft: string = "", needsHuman: boolean = false): B2RiskReason | null {
  const review = normalizeReviewText(original);
  const reply = normalizeReviewText(draft);
  const payment = /退(?:钱|款|费)|赔偿|赔付|索赔|补偿|免单/u;
  if (chargeDispute.test(review) || chargeDispute.test(reply) || payment.test(review) || payment.test(reply)) return "payment";
  // 原评或草稿单独出现“吃出”时保留人工核对，避免遗漏未列举的异物。
  if (safetyIncident.test(review) || safetyIncident.test(reply) || review.includes("吃出") || reply.includes("吃出")) return "safety";
  if (seriousDispute.test(review) || seriousDispute.test(reply)) return "dispute";
  if (/保证|承诺|赠送|送券|优惠券|一定会|绝不再|已(?:经)?.{0,8}(?:调查|核实|查明|处罚|整改|培训|处理完|联系您|联系你|解决)|经(?:过)?核实/u.test(reply)) return "commitment";
  return needsHuman ? "human_review" : null;
}

/** 合并本轮正文及现行和旧版审校依据，供批量资格与后台领取复核。 */
export function b2TaskRisk(task: B2Task): B2RiskReason | null {
  return b2ContentRisk(task.review.text, task.draft, !!(task.analysis?.needsHuman || task.questions?.length));
}

/** 无任务时按评价内容展示核实提示。 */
export function b2ContentFlag(original: string, draft: string = ""): string {
  const reason = b2ContentRisk(original, draft);
  return reason ? riskLabels[reason] : "";
}

/** 已有任务时展示当前首要核实原因。 */
export function b2ReviewFlag(task: B2Task): string {
  const reason = b2TaskRisk(task);
  return reason ? riskLabels[reason] : "";
}

/** 批量采用和批量跳过共用同一资格。 */
export function b2CanBatch(task: B2Task): boolean {
  return b2BatchState(task.review, task) === "adopt";
}

/** 无稿仅可批量起草。缺少当前审校依据的普通稿可以逐条处理，不因此标记风险。 */
export function b2BatchState(review: B2Review, task?: B2Task): "draft" | "adopt" | "single" | "blocked" {
  if (review.sourceKind !== "internal_feedback" && review.sourceKind !== "platform_review") return "blocked";
  if (!task) return b2ContentRisk(review.text) ? "blocked" : "draft";
  if (task.mode !== "feedback" || task.shopId !== review.shopId || task.review.shopId !== review.shopId || task.review.id !== review.id ||
      task.review.sourceKind !== review.sourceKind || task.review.text !== review.text || task.handlingStatus === "in_progress" || b2TaskRisk(task)) return "blocked";
  const status = b2Status(task);
  if (status === "ready") {
    return Number.isSafeInteger(task.draftVersion) && task.draftVersion > 0 &&
      task.reviewedDraft?.draftVersion === task.draftVersion && task.reviewedDraft.revision === task.revision ? "adopt" : "single";
  }
  // 即使还没有正文，也不能通过批量起草把失败的商家修改要求替换为默认起草。
  if (status === "failed" && (task.request?.action === "revise" || (!task.request && b2MerchantMessages(task).length))) return "blocked";
  return !task.draft.trim() && (status === "pending" || status === "failed") ? "draft" : "blocked";
}
