/** B2 独立的模型调用配置；复用百炼连接，凭据始终留在服务端。 */
import "server-only";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";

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
  return settingsSchema.parse(getServerRuntimeConfig().ai.b2);
}
