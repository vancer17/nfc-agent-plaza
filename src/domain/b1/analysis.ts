/** B1 一次性计算的内部契约。只有执行服务接收程序，工作台按文件编号复核授权并登记调用。 */
import { z } from "zod";
import { workspaceAttachmentLimit } from "./workspace.ts";

const fileIds = z.array(z.uuid()).max(workspaceAttachmentLimit);
// 多模态服务会用另一种正则引擎解析工具的 JSON Schema，Unicode 属性检查仅在本地执行。
const outputName = z.string().trim().regex(/^[^/\\<>:"|?*]{1,64}\.(xlsx|png)$/u).refine(
  /** 拒绝 C0、C1 以及 DEL，上传和发布成果时使用相同校验。 */
  (name): boolean => !/\p{Cc}/u.test(name),
);
/** 成果只接收普通标量组成的数据表。禁止上传二进制、公式对象、嵌入式内容或路径。 */
export const exportTable = z.array(z.array(z.union([z.string().max(2048), z.number(), z.boolean(), z.null()]))
  .min(1).max(40)).min(2).max(8193).refine(
    /** 限制单次表格的总规模和稀疏行，避免图表与数据表对应错误。 */
    (rows): boolean => rows.length * rows[0].length <= 32768 && rows.every(
      /** 数据行必须与表头列数相同。 */
      (row): boolean => row.length === rows[0].length,
    ),
  );
/** 程序不能指定挂载路径、网络或运行参数。空文件列表可用于直接核算。 */
export const analysisInput = z.strictObject({
  fileIds: fileIds.describe("按需要处理的顺序传入可见文件版本 id。只需计算时传空数组。"),
  renderIds: fileIds.optional().describe("fileIds 中需要先转为 PDF 的 Office 文件编号，按需查看页图时传。其他文件仍为原件。"),
  outputName: outputName.optional().describe("仅店主要求导出或作图时传文件名（.xlsx 或 .png），并在程序中调用一次 export_rows(rows)。"),
  code: z.string().min(1).describe("独立的 Python 3 程序，print 关键依据、口径和结果。"),
});
/** 单次计算有限的标准输出或错误回执。 */
export const analysisResult = z.strictObject({ ok: z.boolean(), output: z.string().max(16000),
  artifact: z.strictObject({ name: outputName, rows: exportTable }).optional() });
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
    /** 只有本轮仍然有权读取时才发布计算结果。 */
    z.strictObject({ op: z.literal("finish"), result: analysisResult }),
  ]),
});
/** Web 与 Worker 共用的内部分析请求。 */
export type AnalysisCommand = z.infer<typeof analysisCommand>;
