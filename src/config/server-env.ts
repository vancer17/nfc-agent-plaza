/** A1 服务端兼容入口；具体校验与环境覆盖统一由运行配置模块负责。 */
import "server-only";
import { getServerRuntimeConfig } from "./runtime";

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
  return getServerRuntimeConfig().ai.a1;
}
