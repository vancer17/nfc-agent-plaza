// @vitest-environment node
/** 验证经营问答启用条件和传给工作台的接收方信息。 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diagnosisCapabilities } from "./capabilities";
import { groupPageScope } from "./group-scope";

beforeEach(
  /** 清除外部服务环境，保证本测试只使用临时设置的凭证。 */
  (): void => {
    for (const name of [
      "ALIBABA_API_KEY", "A1_LLM_BASE_URL", "A1_LLM_MODEL", "A1_LLM_TIMEOUT_MS", "B1_WORKER_TOKEN", "B1_VISION_API_KEY",
      "PLAZA_CONFIG_FILE", "B1_RESPONSES_URL", "B1_RESPONSES_MODEL",
    ]) vi.stubEnv(name, undefined);
  },
);

afterEach(
  /** 还原本用例修改的能力配置。 */
  (): void => { vi.unstubAllEnvs(); },
);

it("执行身份和模型接收方都已配置才能开启单店与跨店问答",
  /** 使用同一页面门店集合检查执行身份与范围键，页面仅接收业务能力。 */
  (): void => {
    const stores = [{ id: "one" }, { id: "two" }];
    expect(diagnosisCapabilities()).toEqual({ chatEnabled: false });
    const first = groupPageScope("owner", stores);
    expect(first.chatEnabled).toBe(false);
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    expect(diagnosisCapabilities().chatEnabled).toBe(false);
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/v1");
    expect(groupPageScope("owner", stores).chatEnabled).toBe(false);
    vi.stubEnv("B1_RESPONSES_MODEL", "main");
    expect(diagnosisCapabilities().chatEnabled).toBe(true);
    expect(groupPageScope("owner", stores.reverse())).toMatchObject({ chatEnabled: true, clientKey: first.clientKey });
    expect(groupPageScope("owner", []).chatEnabled).toBe(false);
    expect(groupPageScope("another", stores).clientKey).not.toBe(first.clientKey);
  },
);

it("问答仅公开主模型的接收方标识和名称，其他服务密钥不开放额外操作",
  /** 配置其他服务和主模型，核对目录、凭证与端点信息的公开范围。 */
  (): void => {
    vi.stubEnv("ALIBABA_API_KEY", "secret");
    expect(diagnosisCapabilities()).toEqual({ chatEnabled: false });
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    vi.stubEnv("B1_VISION_BASE_URL", "https://example.test/private?key=private");
    vi.stubEnv("B1_VISION_API_KEY", "secret");
    vi.stubEnv("B1_VISION_MODEL", "vision");
    expect(diagnosisCapabilities().processor).toBeUndefined();
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/private/v1/");
    vi.stubEnv("B1_RESPONSES_MODEL", "main");
    const capability = diagnosisCapabilities();
    expect(capability).toEqual({ chatEnabled: true,
      processor: { id: expect.stringMatching(/^[a-f0-9]{64}$/), label: "main · main.test" } });
    expect(JSON.stringify(capability)).not.toMatch(/private|secret/);
    expect(groupPageScope("owner", [{ id: "shop" }]).processor).toEqual(capability.processor);
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/private/v1");
    expect(diagnosisCapabilities().processor).toEqual(capability.processor);
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/another");
    expect(diagnosisCapabilities().processor?.id).not.toBe(capability.processor?.id);
  },
);
