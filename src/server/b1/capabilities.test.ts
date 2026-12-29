// @vitest-environment node
/** 工作台按执行服务身份和独立单表配置开放能力。 */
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
    expect(diagnosisCapabilities("one")).toEqual({ chatEnabled: false, workbookEnabled: false });
    const first = groupPageScope("owner", stores);
    expect(first.chatEnabled).toBe(false);
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    expect(diagnosisCapabilities("two").chatEnabled).toBe(false);
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/v1");
    expect(groupPageScope("owner", stores).chatEnabled).toBe(false);
    vi.stubEnv("B1_RESPONSES_MODEL", "main");
    expect(diagnosisCapabilities("two")).toMatchObject({ chatEnabled: true, workbookEnabled: false });
    expect(groupPageScope("owner", stores.reverse())).toMatchObject({ chatEnabled: true, clientKey: first.clientKey });
    expect(groupPageScope("owner", []).chatEnabled).toBe(false);
    expect(groupPageScope("another", stores).clientKey).not.toBe(first.clientKey);
  },
);

it("独立单表只在单店启用，不要求配置执行服务",
  /** 分别打开单表和经营问答，核对两种能力的独立性。 */
  (): void => {
    vi.stubEnv("ALIBABA_API_KEY", "workbook");
    expect(diagnosisCapabilities("shop")).toEqual({ chatEnabled: false, workbookEnabled: true });
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    vi.stubEnv("B1_VISION_BASE_URL", "https://example.test/private?key=private");
    vi.stubEnv("B1_VISION_API_KEY", "secret");
    vi.stubEnv("B1_VISION_MODEL", "vision");
    expect(diagnosisCapabilities("shop").processor).toBeUndefined();
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/private/v1/");
    vi.stubEnv("B1_RESPONSES_MODEL", "main");
    const capability = diagnosisCapabilities("shop");
    expect(capability).toEqual({ chatEnabled: true, workbookEnabled: true,
      processor: { id: expect.stringMatching(/^[a-f0-9]{64}$/), label: "main · main.test" } });
    expect(JSON.stringify(capability)).not.toMatch(/private|secret/);
    expect(groupPageScope("owner", [{ id: "shop" }]).processor).toEqual(capability.processor);
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/private/v1");
    expect(diagnosisCapabilities().processor).toEqual(capability.processor);
    vi.stubEnv("B1_RESPONSES_URL", "https://main.test/another");
    expect(diagnosisCapabilities().processor?.id).not.toBe(capability.processor?.id);
  },
);
