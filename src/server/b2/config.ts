/** B2 独立的模型调用配置；复用百炼连接，凭据始终留在服务端。 */
import "server-only";
import { z } from "zod";

const settingsSchema = z.object({
  apiKey: z.string().trim().nullable(),
  baseUrl: z.url(),
  model: z.string().trim().min(1),
  timeoutMs: z.coerce.number().int().min(1000).max(60000),
  maxSteps: z.coerce.number().int().min(2).max(6),
});
export type B2ServerConfig = z.infer<typeof settingsSchema>;

/** 未单独配置 B2 时沿用现有模型连接；回复任务使用独立的总时限。 */
export function getB2ServerConfig(): B2ServerConfig {
  return settingsSchema.parse({
    apiKey: process.env.B2_LLM_API_KEY?.trim() || process.env.ALIBABA_API_KEY?.trim() || null,
    baseUrl: process.env.B2_LLM_BASE_URL || process.env.A1_LLM_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: process.env.B2_LLM_MODEL || process.env.A1_LLM_MODEL || "qwen-plus",
    timeoutMs: process.env.B2_LLM_TIMEOUT_MS || 45000,
    maxSteps: process.env.B2_LLM_MAX_STEPS || 4,
  });
}
