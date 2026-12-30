/** B1 商户会话的受理、追问和可见事件契约。运行凭证、原生消息与 SSE 序号不进入业务载荷。 */
import { noteProposalSchema } from "./operating-note";
import { supplementSchema } from "./supplement";
import { z } from "zod";
import type { B1MapResult } from "./map-investigation";
import type { FieldPhotoEvidence } from "./field-photo";
import type { ReviewEvidence } from "./reviews";

/** 经营问题和整组追问答复合成的可见消息上限。 */
export const chatMessageLimit = 4000;
/** 单题可补充的文字上限，不包括该题已选标签。 */
export const responseTextLimit = 1200;

const nonblank = z.string().regex(/\S/);
const timestamp = z.iso.datetime({ offset: true });
const distinctIds = z.array(nonblank).refine(
  /** 在同一题或同一组问题中拒绝重复编号，保证每个选择可唯一定位。 */
  (ids: string[]): boolean => new Set(ids).size === ids.length,
);

/** 本轮查阅范围由服务端结合当前授权校验，独立于是否附带文字。 */
export const evidenceScopeSchema = z.enum([
  /** 当前授权的门店范围，单店可同时使用所选附件。 */
  "store",
  /** 兼容旧版只允许使用所选版本的会话和草稿。 */
  "selectedFiles",
]);
/** 提问与运行回执共用的资料范围。 */
export type EvidenceScope = z.infer<typeof evidenceScopeSchema>;

/** 单店与跨店提交问题时使用的接收方标识，页面无需知道模型名称和地址。 */
export interface B1Processor { id: string }

/** 单题回答按业务编号绑定，保留空值以表示此题未答。 */
export const responseSchema = z.strictObject({
  questionId: nonblank,
  choiceIds: distinctIds,
  text: z.string().max(responseTextLimit),
});
/** 经营者对一个问题的选择和文字补充。 */
export type ClarificationResponse = z.infer<typeof responseSchema>;

const questions = z.strictObject({
  id: nonblank,
  expiresAt: timestamp,
  questions: z.array(nonblank).min(1),
  questionIds: distinctIds,
  descriptions: z.array(z.string()).optional(),
  choices: z.array(z.array(nonblank)),
  choiceIds: z.array(distinctIds),
  multiSelect: z.array(z.boolean()),
});
/** 待答事项中的每题及每个候选项必须有对应编号，防止下标错位导致误答。 */
export const clarificationSchema = questions.refine(
  /** 检查问题、说明、选项和选择方式能否按题一一配对。 */
  (value: z.infer<typeof questions>): boolean => {
    const count = value.questions.length;
    if (value.questionIds.length !== count || value.multiSelect.length !== count ||
        value.choices.length !== count || value.choiceIds.length !== count ||
        (value.descriptions && value.descriptions.length !== count)) return false;
    for (const [i, labels] of value.choices.entries()) {
      if (labels.length !== value.choiceIds[i].length) return false;
    }
    return true;
  },
);
/** SSE 和历史记录可直接恢复的待答事项。 */
export type Clarification = z.infer<typeof clarificationSchema>;

/** 资料使用程度从低到高排列，文件已提供并不代表读过或引用过。 */
export const sourceStage = z.enum([
  /** 经营者选入，仅授予本轮访问权限。 */
  "provided",
  /** 工具检索到目录条目，尚未读取内容。 */
  "searched",
  /** 工具已实际读取资料或获得计算结果。 */
  "read",
  /** 已核对本轮读取记录并明确引用。 */
  "cited",
]);

/** 服务端确认的依据快照。文件按版本编号回看，独立计算结果各有自己的来源编号。 */
export const sourceSchema = z.strictObject({
  id: nonblank,
  name: nonblank,
  summary: nonblank,
  stage: sourceStage.optional(),
  /** 图像投递状态与资料检索、引用阶段各自独立。 */
  imageStatus: z.enum([
    /** 用户可预览，未授权发送。 */
    "preview",
    /** 本次运行已获许可，尚无投递凭据。 */
    "allowed",
    /** 该版本未能生成可用图块。 */
    "failed",
    /** 已进入发送阶段，尚无上游确认。 */
    "unknown",
    /** 至少一包获得上游确认。 */
    "sent",
  ]).optional(),
  /** 工作台已生成可预览和下载的分析成果。 */
  generated: z.literal(true).optional(),
  fileId: z.uuid().optional(),
  fileName: nonblank.optional(),
  version: z.int().positive().optional(),
  sheet: nonblank.optional(),
  metric: nonblank.optional(),
  resultId: z.uuid().optional(),
  /** 仅由服务端公开检索或正文读取产生，不从模型回答中提取网址。 */
  publicLinks: z.array(z.strictObject({
    index: z.int().positive(), title: nonblank, url: z.url({ protocol: /^https$/u }).max(1024),
  })).max(8).optional(),
  details: z.array(nonblank).max(8).optional(),
  truncated: z.boolean().optional(),
  limitations: z.array(nonblank).optional(),
});
/** 当前轮次和已存历史共用的来源摘要。未记录使用程度的旧摘要只显示原文。 */
export type ChatSource = z.infer<typeof sourceSchema>;

/** 按编号合并一批依据快照，保留首次出现顺序。迟到的低阶段不能覆盖引用，同文件的多次计算分别保留。 */
export function mergeChatSources(sources: readonly ChatSource[] | undefined, incoming: readonly ChatSource[]): ChatSource[] {
  const result = new Map<string, ChatSource>();
  for (const source of sources ?? []) result.set(source.id, source);
  for (const source of incoming) {
    const previous = result.get(source.id)?.stage;
    if (!previous || (source.stage && sourceStage.options.indexOf(source.stage) >= sourceStage.options.indexOf(previous))) {
      result.set(source.id, source);
    }
  }
  return Array.from(result.values());
}

/** 已归档报告的可用格式，预览与下载地址按业务轮次生成。 */
export const reportSchema = z.strictObject({
  artifactId: z.uuid().optional(), version: z.int().positive().optional(), summary: nonblank.optional(),
  missing: z.array(z.enum([
    /** 主报告及其派生导出。 */
    "html",
    /** 已登记的明细表。 */
    "xlsx",
  ])).optional(),
  title: nonblank, fileName: nonblank.optional(), html: z.boolean(), excel: z.boolean(),
});
/** 会话只展示服务端已确认的报告。 */
export type ChatReport = z.infer<typeof reportSchema>;

/** 报告卡下载入口与模型回执共用实际可用的导出格式，HTML 原件用于在线预览。 */
export function reportDownloads(report: ChatReport): { format: string; name: string }[] {
  const html = report.html && !report.missing?.includes("html");
  const downloads = [];
  if (html) downloads.push({ format: "pdf", name: "PDF" });
  if (report.excel && !report.missing?.includes("xlsx")) downloads.push({ format: "xlsx", name: "Excel 明细" });
  if (html) downloads.push({ format: "docx", name: "Word" });
  return downloads;
}

/** 公开的进度条目类别，不承载工具原始参数。 */
const progressKind = z.enum([
  /** 工具执行。 */
  "tool",
  /** 分析阶段。 */
  "stage",
]);

/** 单店现场资料的公开形态由各自领域定义。 */
export type FieldEvidence = B1MapResult | FieldPhotoEvidence | ReviewEvidence;
const point = z.object({ lng: z.number(), lat: z.number(), name: z.string() });
const reference = z.object({ source: z.string(), id: z.string() });
const place = point.extend({
  ...reference.shape, address: z.string(), category: z.string().optional(), distanceMeters: z.number().optional(),
  floor: z.string().optional(), needsReview: z.boolean().optional(), references: z.array(reference),
});
const strings = z.array(z.string());
/** 在消息流边界核验现场资料，缺少图片、路线或评价的必需字段时拒绝整帧。 */
const fieldEvidence: z.ZodType<FieldEvidence> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("photo"), photoId: nonblank, url: nonblank, uploadedAt: z.string(),
    status: z.enum([
      /** 照片已核对。 */
      "analyzed",
      /** 本轮无法核对。 */
      "unavailable",
    ]), limitations: strings, visibleText: strings,
    observations: z.array(z.object({
      text: z.string(), box: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
    })),
  }),
  z.object({
    kind: z.literal("reviews"), label: z.string(), datasetId: nonblank, observedAt: z.string(),
    fileName: z.string(), shopName: z.string(), url: nonblank, total: z.number(), written: z.number(),
    dated: z.number(), start: z.string().nullable(), end: z.string().nullable(), duplicates: z.number(),
    otherStore: z.number(), omitted: z.number(), draft: z.number(), anonymousRows: z.number(),
    sources: z.array(z.object({ name: z.string(), count: z.number() })),
    additionalSources: z.number(), namedStore: z.boolean(),
  }),
  z.object({
    kind: z.literal("map"), status: z.enum([
      /** 已核对完整结果。 */
      "ready",
      /** 仅部分点位可用。 */
      "partial",
      /** 等待商户补充位置。 */
      "needs_input",
      /** 本轮无法读取。 */
      "unavailable",
    ]),
    label: z.string(), source: z.string(), observedAt: z.string(), crs: z.literal("gcj02"),
    center: point.optional(), places: z.array(place), matchedStore: place.optional(),
    route: z.object({
      origin: point, destination: point, source: z.string(), distanceMeters: z.number(),
      durationSeconds: z.number(), path: z.array(z.tuple([z.number(), z.number()])),
    }).optional(),
    details: z.array(z.object({
      reference, name: z.string(), address: z.string().optional(), category: z.string().optional(),
      rating: z.number().optional(), averagePrice: z.number().optional(), openingHours: z.string().optional(),
      limitations: strings,
    })).optional(),
    walks: z.array(z.object({
      origin: z.string(), source: z.string().optional(), distanceMeters: z.number().optional(),
      durationSeconds: z.number().optional(), note: z.string().optional(),
    })).optional(),
    locationQuery: z.object({ address: z.string(), scope: z.string() }).optional(),
    locationIssue: z.object({
      code: z.enum([
        /** 地址尚未提供。 */
        "missing_address",
        /** 查询未匹配。 */
        "no_match",
        /** 存在多个可能的位置。 */
        "ambiguous",
        /** 只能定位到片区。 */
        "coarse",
        /** 服务本轮不可用。 */
        "service_unavailable",
      ]),
      address: z.string(), scope: z.string(), source: z.string(),
    }).optional(),
    radiusMeters: z.number(), keyword: z.string(), notes: strings,
    counts: z.object({
      raw: z.number(), unique: z.number(), ambiguous: z.number(), removed: z.number(), merged: z.number(),
    }).optional(),
  }),
]);

/** 只允许持久化并发送可见事件，终态以 done、clarification、error 表达。 */
export const chatEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("session"), sessionId: nonblank, supplement: supplementSchema.optional(), workspaceFileIds: distinctIds.optional() }),
  z.strictObject({
    type: z.literal("progress"), text: z.string(), kind: progressKind,
  }),
  z.strictObject({ type: z.literal("noteProposal"), proposal: noteProposalSchema }),
  z.strictObject({ type: z.literal("source"), source: sourceSchema }),
  z.strictObject({ type: z.literal("evidence"), text: z.string(), evidence: fieldEvidence }),
  z.strictObject({ type: z.literal("delta"), text: z.string() }),
  z.strictObject({ type: z.literal("answer"), text: z.string(), turnId: nonblank }),
  z.strictObject({
    type: z.literal("done"), text: z.string(), turnId: nonblank.optional(),
    report: reportSchema.nullish(),
  }),
  clarificationSchema.safeExtend({ report: reportSchema.nullish(), turnId: nonblank.optional(), type: z.literal("clarification"), text: nonblank }),
  z.strictObject({
    type: z.literal("error"), report: reportSchema.nullish(), turnId: nonblank.optional(), text: nonblank, code: nonblank.optional(),
    partialText: z.string().optional(),
  }),
]);
/** 单店、跨店及恢复订阅共用的可见业务事件。 */
export type ChatEvent = z.infer<typeof chatEventSchema>;

/** 受理回执与按请求或会话查询共用的运行视图。 */
export const clientRunSchema = z.strictObject({
  runId: nonblank,
  sessionId: nonblank,
  requestId: nonblank,
  status: z.enum([
    /** 已受理，等待领取。 */
    "accepted",
    /** 正在分析。 */
    "running",
    /** 已申请停止，等待确认。 */
    "stopping",
    /** 回答已提交。 */
    "done",
    /** 本轮结束，等待补充。 */
    "waiting",
    /** 本轮中断。 */
    "failed",
    /** 已确认手动停止。 */
    "stopped",
  ]),
  question: z.string(),
  /** 已受理的续答只公开本次可继续使用的目标，便于执行中断后重新编辑。 */
  original: z.string().optional(),
  evidenceScope: evidenceScopeSchema,
  supplement: supplementSchema.optional(),
  attachmentsOnly: z.boolean().optional(),
  skipped: z.boolean().optional(),
  workspaceFileIds: distinctIds.optional(),
  /** 仅供在途运行提示和撤回，不作为后续提交的授权。 */
  imageFileIds: distinctIds.optional(),
  createdAt: timestamp.optional(),
  turnId: nonblank.optional(),
});
/** 商户侧按业务编号订阅和停止的运行记录。 */
export type ClientRun = z.infer<typeof clientRunSchema>;
