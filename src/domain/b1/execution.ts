/** B1 执行进程和工作台之间的私有协议。只把本轮所需的提示和短期凭证交给执行进程。 */
import { z } from "zod";
import { copyLine, starterQuestionsSchema } from "./chat-copy.ts";

/** 单轮工具的独立凭证头，不接受执行票据。 */
export const storeToolHeader = "X-B1-Store-Access";

/** 硬上限同时约束执行进程和业务服务，避免断联后无限占用资源。 */
export const executionLimits = {
  /** 派发前可重领的总尝试次数。 */
  attempts: 3,
  /** 每个 MCP 请求含信封的字节上限。 */
  toolInputBytes: 64 * 1024,
  /** 每个实际出站包扣除图像数据网址后的字节上限。 */
  requestBytes: 512 * 1024,
  /** 单包所有图像数据网址的编码后字节上限，工具续答也按整包核验。 */
  imageBytes: 8 * 1024 * 1024,
  /** 模型收到的单份工具返回体字节数。 */
  receiptBytes: 32768,
  /** 本轮可持久化的可见正文长度。 */
  answerChars: 32768,
  /** 单次模型响应事件流的传输上限，按解码后的实际字节计量。 */
  responseBytes: 8 * 1024 * 1024,
  /** 每包向提供方声明的最大生成量，包含推理输出。 */
  maxOutputTokens: 16384,
  /** 单个上游请求连同事件流的 I/O 时限。 */
  upstreamMs: 60000,
  /** 从首次领取开始的进程保护，正常完成由原生终态决定。 */
  lifetimeMs: 30 * 60_000,
} as const;

const lease = z.strictObject({
  runId: z.uuid(), attempt: z.int().positive(), ticket: z.string().regex(/^[0-9a-f]{64}$/),
});

/** 图像序号以本次最终文件清单为准，从一开始，允许只授权其中一部分。 */
export const imageRefSchema = z.strictObject({
  id: z.uuid(), version: z.int().positive(), position: z.int().positive(),
});
/** 图片内容和来源版本均使用 SHA-256 摘要绑定，原件摘要仅在工作台保存。 */
export const imageDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** 一次读取只返回指定版本的无元数据 JPEG，处理失败时没有可投递内容。 */
export const imageResponseSchema = imageRefSchema.extend({
  content: z.strictObject({
    url: z.string().max(executionLimits.imageBytes).startsWith("data:image/jpeg;base64,"),
    digest: imageDigestSchema,
  }).optional(),
});

/** Web 按当前授权组装任务。工具仅使用独立的工具凭证，不能持有执行票据。 */
export const jobSchema = lease.extend({
  /** 持久轮次各写独立目录，恢复目标只来自上一轮已提交且仍获授权的关联。 */
  native: z.strictObject({
    /** 仅复制用于本轮，退出后销毁，不提交新的恢复键。 */
    temporary: z.literal(true).optional(),
    key: z.uuid(), resume: z.strictObject({ key: z.uuid(), threadId: z.string().min(1).max(160) }).optional(),
  }).optional(),
  /** 绑定经营者提交时已核对的主模型接收方。 */
  processorId: z.string().regex(/^[0-9a-f]{64}$/),
  /** 任务不含图片内容，执行槽按代次另行领取。 */
  images: z.array(imageRefSchema).nonempty().optional(),
  /** 仅提交图片且没有其他材料时，所有图片准备失败不能伪装成正常问答。 */
  imagesOnly: z.boolean().optional(),
  prompt: z.string().min(1), instructions: z.string().min(1), access: z.string().regex(/^run_[0-9a-f]{64}$/),
});
/** 经过校验的一次任务领取结果。 */
export type Job = z.infer<typeof jobSchema>;

/** 模型代理允许传回的异常原因，不含上游响应正文或图像。 */
const providerFailures = [
  /** 上游单次请求未及时结束。 */
  "upstream_timeout",
  /** 实际请求、响应或上下文超出可传输范围。 */
  "payload_too_large",
  /** 已发出的请求没有可信终帧。 */
  "upstream_interrupted",
  /** 续包丢失本轮已验证的操作与回执。 */
  "context_changed",
] as const;
/** 原生回合和请求代理共用的可见故障分类。 */
export type ProviderFailure = typeof providerFailures[number];

/** 可重复提交的执行事实，业务终态由工作台原子决定。 */
export const reportSchema = z.discriminatedUnion("kind", [
  /** 代理发出请求之前登记临时线程，避免失租重放。 */
  z.strictObject({ kind: z.literal("started"), thread: z.string().min(1).max(160), turn: z.string().min(1).max(160) }),
  /** 代理已验证整包，出站前请求重新核验当前授权和有序图像摘要。 */
  z.strictObject({
    kind: z.literal("sending"), sequence: z.int().positive(), bodyBytes: z.int().positive(),
    imageBytes: z.int().nonnegative().max(executionLimits.imageBytes),
    images: z.array(imageRefSchema.extend({ digest: imageDigestSchema })),
    /** 历史图块仅以实际出站摘要和长度核对。 */
    priorImages: z.array(z.strictObject({ digest: imageDigestSchema, bytes: z.int().positive() })).max(256).optional(),
    /** 沙箱派生画面按已完成的计算调用核验，不混入经营者授权的照片清单。 */
    views: z.array(z.strictObject({ callId: z.string().min(1).max(200), bytes: z.int().positive() })).max(128).optional(),
  }),
  /** 原生进程启动的计算或看图操作。应用不接收其内部命令或画面。 */
  z.strictObject({ kind: z.literal("activity"), callId: z.string().min(1).max(200), operation: z.enum(["exec_command", "view_image"]) }),
  /** 上游已返回成功的事件流响应头，不代表已经理解图像。 */
  z.strictObject({ kind: z.literal("received"), sequence: z.int().positive() }),
  /** 单个上游请求的完整响应。供应商没有返回用量时不能把未知值当成零。 */
  z.strictObject({
    kind: z.literal("settled"), sequence: z.int().positive(),
    responseBytes: z.int().positive().max(executionLimits.responseBytes),
    input: z.int().nonnegative().optional(), output: z.int().nonnegative().optional(),
  }),
  /** 已确认属于最终回答的正文分片。 */
  z.strictObject({ kind: z.literal("delta"), text: z.string().min(1).max(executionLimits.answerChars) }),
  /** 原生回合的累计模型用量。 */
  z.strictObject({ kind: z.literal("usage"), input: z.int().nonnegative(), output: z.int().nonnegative() }),
  /** 子进程成功终结后才接收最终正文。 */
  z.strictObject({ kind: z.literal("done"), text: z.string().trim().min(1).max(executionLimits.answerChars) }),
  /** 执行异常以有限原因码回传，不写入原始模型错误。 */
  z.strictObject({ kind: z.literal("failed"), reason: z.enum([
    /** 到达进程保护边界。 */
    "lifetime",
    ...providerFailures,
    /** 运行环境中断。 */
    "runtime",
    /** 执行进程关闭。 */
    "shutdown",
    /** 目标与商户确认的接收方不一致。 */
    "processor_changed",
    /** 原生回合未能确认完整终答。 */
    "answer_missing",
    /** 唯一依据无法随问发送。 */
    "image_unavailable",
  ]) }),
  /** 中止已生效或子进程已回收。 */
  z.strictObject({ kind: z.literal("stopped") }),
]);
/** 内部进度和终态回执，不能由浏览器指定。 */
export type RunReport = z.infer<typeof reportSchema>;

/** 一次展示任务最多发送一个请求。工作台与执行槽按相同上限保护当日传输量。 */
export const copyLimits = {
  /** 已编码的请求体。 */
  requestBytes: 32 * 1024,
  /** 解码后的响应体。 */
  responseBytes: 64 * 1024,
  /** 限制短文案的生成长度。 */
  maxOutputTokens: 512,
} as const;

/** 会话展示文案使用相同接收方，不分发业务工具或文件授权。 */
export const copyJobSchema = z.strictObject({
  id: z.uuid(), processorId: jobSchema.shape.processorId,
  kind: z.enum([
    /** 首次成功问答的主题。 */
    "title",
    /** 空会话下可直接提交的问题。 */
    "starters",
  ]),
  input: z.string().min(1).max(4096),
});
/** 当前展示任务的最小执行载荷。 */
export type CopyJob = z.infer<typeof copyJobSchema>;

/** 模型输出和工作台接收共用同一份可显示的文案契约。 */
export const copyResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("title"), title: copyLine.min(2).max(20) }),
  z.strictObject({ kind: z.literal("starters"), questions: starterQuestionsSchema }),
]);
/** 工作台按实际领取的种类保存，失败时只使用本地备选内容。 */
export type CopyResult = z.infer<typeof copyResultSchema>;

/** 领取不接受门店参数。续租和回执始终绑定同一票据、运行与尝试代次。 */
export const executionRequest = z.discriminatedUnion("op", [
  /** 空闲执行槽领取一个可用任务。 */
  z.strictObject({ op: z.literal("claim") }),
  /** 由工作台领取并提交一项已获明确授权的自动整理任务。 */
  z.strictObject({ op: z.literal("capture") }),
  /** 独立槽按已配置的主模型接收方领取展示任务。 */
  z.strictObject({ op: z.literal("claimCopy"), processorId: jobSchema.shape.processorId }),
  /** 不携带商户、门店和会话编号，按已领取的任务核对归属。 */
  z.strictObject({ op: z.literal("finishCopy"), id: z.uuid(), processorId: jobSchema.shape.processorId, result: copyResultSchema.nullable() }),
  /** 独立于工具通道的单版本原生图片读取。 */
  lease.extend({ op: z.literal("image"), image: imageRefSchema }),
  /** 由工作台决定是否继续运行。 */
  lease.extend({ op: z.literal("renew") }),
  /** 单个执行槽按发送顺序递增编号，重传时保持原值。 */
  lease.extend({ op: z.literal("report"), eventKey: z.int().positive(), event: reportSchema }),
]);
/** 内部任务请求，不包含任何可由模型修改的授权字段。 */
export type ExecutionRequest = z.infer<typeof executionRequest>;
/** 续租和回执的控制结果，停止中仍需要进程确认退出。 */
export const controlSchema = z.strictObject({
  state: z.enum([
    /** 当前尝试继续执行。 */
    "running",
    /** 已撤销工具授权，等待进程回收确认。 */
    "stopping",
    /** 本轮不再接受新的工作。 */
    "closed",
  ]),
  /** 仅结算接近资源边界时随下一次工具回执转交。 */
  resourceHint: z.string().max(256).optional(),
});
/** 服务端返回的运行指令。 */
export type Control = z.infer<typeof controlSchema>;
