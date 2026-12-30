/** B1 一次性计算的内部契约。只有执行服务接收程序，工作台按文件编号复核授权并登记调用。 */
import { z } from "zod";
import { workspaceAttachmentLimit } from "./workspace.ts";

const fileIds = z.array(z.uuid()).max(workspaceAttachmentLimit);
/** 程序不能指定挂载路径、网络或运行参数。空文件列表可用于直接核算。 */
export const analysisInput = z.strictObject({
  fileIds: fileIds.describe("按需要处理的顺序传入可见文件版本 id。只需计算时传空数组。"),
  code: z.string().min(1).describe("独立的 Python 3 程序，print 关键依据、口径和结果。"),
});
/** 单次计算有限的标准输出或错误回执。 */
export const analysisResult = z.strictObject({ ok: z.boolean(), output: z.string().max(16000) });
/** 按同一调用编号及不可变输入关联开始、取件和提交，参数签名不包含凭据。 */
export const analysisCommand = z.strictObject({
  callId: z.string().trim().min(1).max(200),
  fileIds,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.int().positive(),
  action: z.discriminatedUnion("op", [
    /** 先核验所有文件，预留额度。 */
    z.strictObject({ op: z.literal("start") }),
    /** 单份原件由服务端映射文件类型。 */
    z.strictObject({ op: z.literal("read"), index: z.int().nonnegative() }),
    /** 只有本轮仍然有权读取时才发布计算结果。 */
    z.strictObject({ op: z.literal("finish"), result: analysisResult }),
  ]),
});
/** Web 与 Worker 共用的内部分析请求。 */
export type AnalysisCommand = z.infer<typeof analysisCommand>;
