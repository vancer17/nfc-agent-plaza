/** 经营工作台只接收可用能力。诊断执行与独立单表各自使用启动配置，不向页面暴露凭证。 */
import "server-only";
import { getServerRuntimeConfig } from "@/config/runtime";

/** 对已授权范围返回可用操作。跨店没有单一门店编号，因此只开放经营问答。 */
export function diagnosisCapabilities(shopId?: string): { chatEnabled: boolean; workbookEnabled: boolean } {
  const runtime = getServerRuntimeConfig();
  return { chatEnabled: Boolean(runtime.b1.workerToken), workbookEnabled: Boolean(shopId && runtime.ai.a1.apiKey) };
}
