/** B1 工作台仅接收经营问答状态和公开的模型接收方，不向页面暴露凭证。 */
import "server-only";
import type { B1Processor } from "@/domain/b1/chat";
import { getServerRuntimeConfig } from "@/config/runtime";

/** 单店与跨店均须同时具备执行服务身份和模型接收方。 */
export function diagnosisCapabilities(): { chatEnabled: boolean; processor?: B1Processor } {
  const { workerToken, processor } = getServerRuntimeConfig().b1;
  return workerToken && processor ? { chatEnabled: true, processor } : { chatEnabled: false };
}
