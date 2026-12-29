/** B1 会话测试使用保留域名作为模型接收方，不向运行环境读取真实模型的地址或凭据。 */
import { vi } from "vitest";
import { diagnosisCapabilities } from "@/server/b1/capabilities";

/** 模拟页面获取公开接收方，必须先为测试设置独立执行身份。 */
export function fixtureProcessorId(): string {
  vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
  vi.stubEnv("B1_RESPONSES_URL", "https://fixture.test/v1");
  vi.stubEnv("B1_RESPONSES_MODEL", "fixture-model");
  const processor = diagnosisCapabilities().processor;
  if (!processor) throw new Error("未配置合成问答的执行服务。");
  return processor.id;
}
