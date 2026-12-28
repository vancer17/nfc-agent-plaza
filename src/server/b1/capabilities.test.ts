// @vitest-environment node
/** 工作台按执行服务身份和独立单表配置开放能力，旧 Host 配置不参与业务问答判断。 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diagnosisCapabilities } from "./capabilities";
import { groupPageScope } from "./group-scope";

beforeEach(
  /** 清除外部服务环境，保证本测试只使用临时设置的凭证。 */
  (): void => {
    for (const name of [
      "ALIBABA_API_KEY", "A1_LLM_BASE_URL", "A1_LLM_MODEL", "A1_LLM_TIMEOUT_MS", "B1_WORKER_TOKEN",
      "B1_HOST_DATASOURCE_ID", "B1_HOST_DATA_FILE", "B1_HOST_SHOP_ID", "B1_HOST_BINDINGS", "QWENPAW_DATA_API_TOKEN",
    ]) vi.stubEnv(name, undefined);
  },
);

afterEach(
  /** 还原本用例修改的能力配置。 */
  (): void => { vi.unstubAllEnvs(); },
);

it("旧 Host 已配置时不能替代执行服务，无 Host 绑定时也能开启单店与跨店问答",
  /** 使用同一页面门店集合检查执行身份与范围键，页面仅接收业务能力。 */
  (): void => {
    const stores = [{ id: "one" }, { id: "two" }];
    vi.stubEnv("QWENPAW_DATA_API_TOKEN", "unused");
    vi.stubEnv("B1_HOST_SHOP_ID", "one");
    vi.stubEnv("B1_HOST_DATASOURCE_ID", "unused");
    vi.stubEnv("B1_HOST_DATA_FILE", "/unused.sqlite");
    expect(diagnosisCapabilities("one")).toEqual({ chatEnabled: false, workbookEnabled: false });
    const first = groupPageScope("owner", stores);
    expect(first.chatEnabled).toBe(false);
    vi.stubEnv("QWENPAW_DATA_API_TOKEN", undefined);
    vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
    expect(diagnosisCapabilities("two")).toEqual({ chatEnabled: true, workbookEnabled: false });
    expect(groupPageScope("owner", stores.reverse())).toEqual({ chatEnabled: true, clientKey: first.clientKey });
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
    expect(diagnosisCapabilities("shop")).toEqual({ chatEnabled: true, workbookEnabled: true });
    expect(diagnosisCapabilities()).toEqual({ chatEnabled: true, workbookEnabled: false });
  },
);
