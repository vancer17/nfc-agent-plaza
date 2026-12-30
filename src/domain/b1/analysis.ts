/** B1 一次性计算的内部契约。只有执行服务接收程序，工作台按文件编号复核授权并登记调用。 */
import { z } from "zod";
import { workspaceAttachmentLimit } from "./workspace.ts";

const fileIds = z.array(z.uuid()).max(workspaceAttachmentLimit);
/** 内部提交单个最终文件时用短报头传递调用身份，文件字节走受限的二进制请求体。 */
export const productHeader = "x-b1-product";
/** 只允许工作目录下的普通文件名。Unicode 属性不下发到模型服务的正则引擎。 */
export const productName = z.string().regex(/^[^/\\<>:"|?*]{1,64}\.(png|jpe?g|xlsx|docx|pptx|pdf|csv|txt)$/iu).refine(
  /** 排除隐藏项、控制符、双向文本和换行。 */
  (name: string): boolean => name.isWellFormed() && name.trim() === name && !name.startsWith(".") && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name),
);
/** 文件装载与最终交付互斥，授权和依赖一律由平台核定。 */
export const analysisInput = z.strictObject({
  fileIds: fileIds.optional().describe("装载原件时传可见的文件版本 id。"),
  renderIds: fileIds.optional().describe("同时需要 PDF 副本的 Office 文件编号，必须来自 fileIds。"),
  outputName: productName.optional().describe("交付时仅传 /work 下的文件名，不含目录。每次交付一个已生成的最终文件。"),
}).refine(
  /** 提交原件编号不能改变成果的真实依赖。 */
  (data): boolean => data.outputName ? !data.fileIds?.length && !data.renderIds?.length : Boolean(data.fileIds?.length),
);
/** 按同一调用编号及不可变输入关联开始、取件和提交，参数签名不包含凭据。 */
export const analysisCommand = z.strictObject({
  callId: z.string().trim().min(1).max(200),
  fileIds,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.int().positive(),
  action: z.discriminatedUnion("op", [
    /** 先核验所有文件，预留额度。 */
    z.strictObject({ op: z.literal("start") }),
    /** 只取本次计算选中的原件，必要时由工作台离线生成只读 PDF。 */
    z.strictObject({ op: z.literal("read"), index: z.int().nonnegative(), asPdf: z.literal(true).optional() }),
    /** 暂存完毕，在整批文件首次可见前复核授权。 */
    z.strictObject({ op: z.literal("ready") }),
    /** 只确认装载结果，不上传原生命令和输出。 */
    z.strictObject({ op: z.literal("finish"), result: z.strictObject({ ok: z.boolean(), output: z.string().max(512) }) }),
    /** 内容独立传输，按任务、文件名和调用编号共同核验。 */
    z.strictObject({ op: z.literal("deliver"), title: productName }),
    /** 二进制传输结果未知时只核对原调用的回执，不重新提交文件。 */
    z.strictObject({ op: z.literal("receipt"), title: productName, checksum: z.string().regex(/^[a-f0-9]{64}$/) }),
  ]),
});
/** Web 与 Worker 共用的内部分析请求。 */
export type AnalysisCommand = z.infer<typeof analysisCommand>;
