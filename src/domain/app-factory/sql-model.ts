/** 应用工厂项目和旧版目录共用的浏览器契约，排除代码、目录、数据库和模型配置。 */
import { z } from "zod";
import type { FactorySummary } from "./model";

/** 一轮最多接收四份资料，总大小仍使用工厂原有上限。 */
export const sqlFileLimit = 4;
/** 构建由 multipart 请求发起，其他操作只接受修改意图与版本号。 */
export const sqlOperation = z.enum(["pause", "stop", "publish", "undo", "rename", "retry"]);
/** 项目级操作。 */
export type SqlOperation = z.infer<typeof sqlOperation>;
/** 供目录、最近使用和侧栏共用的简要信息。 */
export type SqlSummary = FactorySummary & {
  engine: "sqlpage" | "baserow"; description: string; updatedAt: number; activatedAt: number;
};
/** 仅显示文件元信息，上传原件不随历史保存。 */
export const sqlTurn = z.object({
  role: z.enum(["user", "assistant"]), text: z.string(),
  files: z.array(z.object({ name: z.string(), size: z.number() })),
});
/** 开发页状态快照，正式版本与可编辑草稿可以同时存在。 */
export type SqlApp = SqlSummary & {
  revision: number; draftTitle: string; hasDraft: boolean; canUndo: boolean; canGenerate: boolean;
  history: z.infer<typeof sqlTurn>[]; checks: string[];
  task: { action: "create" | "modify" | "publish"; stage: string; error: string | null; id: string } | null;
  versions: { title: string; version: number }[];
};
