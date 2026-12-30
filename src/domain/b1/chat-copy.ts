/** B1 会话展示文案。空白页和生成服务共用问句约束，页面不依赖内部调度协议。 */
import { z } from "zod";

// 只接收单行纯文字，隐藏的换行、双向控制符和链接标记不能用来改变按钮或标题的含义。
export const copyLine = z.string().trim().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>`\[\]]+$/u);

/** 每组至少提供一屏可直接发出的短问题。 */
export const starterQuestionsSchema = z.array(copyLine.min(4).max(26).endsWith("？")).min(3).max(6).refine(
  /** 同一批推荐不重复展示同一句话。 */
  (items: string[]): boolean => new Set(items).size === items.length,
);

/** 生成期间同样返回可用的问题。 */
export const starterResponseSchema = z.strictObject({ questions: starterQuestionsSchema, pending: z.boolean() });
/** 新对话推荐接口对外提供的内容及刷新状态。 */
export type StarterResponse = z.infer<typeof starterResponseSchema>;
