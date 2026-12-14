/**
 * A1 服务端配置入口。
 *
 * 只有 Route Handler 和脚本可以读取本文件，负责校验 LLM 凭据、端点和超时。
 * 浏览器永远不能获得 API Key。
 */
import "server-only";

import { z } from "zod";

const ServerEnvSchema = z.object({
  /** 阿里云百炼 API Key。缺少凭据时本次生成不可用。 */
  ALIBABA_API_KEY: z.string().trim().optional(),
  /** 阿里云百炼 OpenAI-compatible 基础地址。 */
  A1_LLM_BASE_URL: z
    .string()
    .url()
    .default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
  /** 阿里云百炼模型名称。 */
  A1_LLM_MODEL: z.string().min(1).default("qwen-plus"),
  /** 单次草稿总超时，必须为 PRD 的 8 秒以下留出余量。 */
  A1_LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(7500).default(7500),
});

/** 已经过校验的服务端 A1 配置。 */
export interface A1ServerConfig {
  /** 阿里云百炼 API Key。 */
  apiKey: string | null;
  /** OpenAI-compatible API 基础地址。 */
  baseUrl: string;
  /** 模型名称。 */
  model: string;
  /** 单次生成总超时时间。 */
  timeoutMs: number;
}

/** 读取并校验当前请求所需的 A1 服务端配置。 */
export function getA1ServerConfig(): A1ServerConfig {
  const parsed = ServerEnvSchema.parse({
    ALIBABA_API_KEY: process.env.ALIBABA_API_KEY,
    A1_LLM_BASE_URL: process.env.A1_LLM_BASE_URL,
    A1_LLM_MODEL: process.env.A1_LLM_MODEL,
    A1_LLM_TIMEOUT_MS: process.env.A1_LLM_TIMEOUT_MS,
  });

  return {
    apiKey: parsed.ALIBABA_API_KEY || null,
    baseUrl: parsed.A1_LLM_BASE_URL,
    model: parsed.A1_LLM_MODEL,
    timeoutMs: parsed.A1_LLM_TIMEOUT_MS,
  };
}
