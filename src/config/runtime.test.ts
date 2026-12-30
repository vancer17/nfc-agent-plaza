/** 统一服务端配置契约：验证 YAML 挂载、环境覆盖、密钥隔离与错误端口拒绝。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getA2LianjingConfig, getB1WorkerConfig, getServerRuntimeConfig, resetRuntimeConfigCache } from "./runtime";

let directory = "";
afterEach(() => {
  resetRuntimeConfigCache();
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

function configFile(content: string): string {
  directory = mkdtempSync(join(tmpdir(), "plaza-config-"));
  const path = join(directory, "plaza.yaml");
  writeFileSync(path, content, { mode: 0o600 });
  vi.stubEnv("PLAZA_CONFIG_FILE", path);
  return path;
}

it("从挂载 YAML 读取运行策略，环境变量只覆盖密钥与明确的部署值", () => {
  configFile(`
storage:
  shopDataDir: /srv/plaza/shops
monitor:
  privateConfigPath: /run/plaza/monitor/config.json
  gateway:
    host: 127.0.0.1
    signalingPort: 19889
    rtspPort: 19554
    mediaPort: 19189
    webrtcLoopback: true
  vision:
    snapshotPort: 19555
security:
  anonymousSessionTtlHours: 48
`);
  vi.stubEnv("ALIBABA_API_KEY", "test-secret");
  vi.stubEnv("A1_LLM_MODEL", "env-model");
  vi.stubEnv("MONITOR_GATEWAY_SIGNALING_PORT", "20000");
  const config = getServerRuntimeConfig();
  expect(config.storage.shopDataDir).toBe("/srv/plaza/shops");
  expect(config.ai.a1.apiKey).toBe("test-secret");
  expect(config.ai.a1.model).toBe("env-model");
  expect(config.monitor).toMatchObject({
    privateConfigPath: "/run/plaza/monitor/config.json",
    gatewaySignalingPort: 20000,
    gatewayRtspPort: 19554,
    webrtcLoopback: true,
    visionSnapshotPort: 19555,
  });
  expect(config.identity.anonymousSessionTtlHours).toBe(48);
  expect(JSON.stringify(config.monitor)).not.toContain("test-secret");
});

it("拒绝未知配置项与越界端口，避免模板拼写错误静默生效", () => {
  configFile("unknown: true\nmonitor:\n  gateway:\n    signalingPort: 80\n");
  expect(() => getServerRuntimeConfig()).toThrow();
});

it("连镜凭据从私有 env 文件读取，项目环境变量优先且缺凭据返回空", () => {
  const path = configFile("storage:\n  lianjingEnvFile: /tmp/unused\n");
  const envFile = join(dirname(path), "lianjing.env");
  writeFileSync(envFile, "A2_LIANJING_BASE_URL=http://127.0.0.1:9000\nA2_LIANJING_USERNAME=file-user\nA2_LIANJING_PASSWORD=file-pass\n", { mode: 0o600 });
  writeFileSync(path, `storage:\n  lianjingEnvFile: ${envFile}\n`);
  vi.stubEnv("A2_LIANJING_USERNAME", "env-user");
  expect(getA2LianjingConfig()).toMatchObject({ base: "http://127.0.0.1:9000", username: "env-user", password: "file-pass" });
  vi.stubEnv("A2_LIANJING_PASSWORD", "");
  expect(getA2LianjingConfig()).toMatchObject({ username: "env-user", password: "file-pass" });
});

it("经营诊断执行服务只读取专用凭证，拒绝携带凭据的地址、明文外站及越界并发",
  /** 隔离检查服务和模型两端配置，缺少模型凭据时不能沿用其他业务的密钥。 */
  (): void => {
    vi.stubEnv("B1_WORKER_TOKEN", "x".repeat(48));
    vi.stubEnv("B1_EXECUTION_URL", "http://127.0.0.1:3000");
    vi.stubEnv("B1_CODEX_BINARY", "/opt/codex");
    vi.stubEnv("B1_WORKER_CONCURRENCY", "2");
    vi.stubEnv("B1_RESPONSES_URL", "https://response.example.test/v1/");
    vi.stubEnv("B1_RESPONSES_MODEL", "fixture-model");
    vi.stubEnv("B1_RESPONSES_API_KEY", undefined);
    vi.stubEnv("ALIBABA_API_KEY", "unrelated-service");
    expect(getB1WorkerConfig).toThrow();
    vi.stubEnv("B1_RESPONSES_API_KEY", "dedicated");
    const config = getB1WorkerConfig();
    expect(config).toMatchObject({ apiKey: "dedicated", baseUrl: "https://response.example.test/v1", concurrency: 2 });
    for (const [key, invalid] of [
      ["B1_EXECUTION_URL", "https://work.example.test/path"],
      ["B1_EXECUTION_URL", "http://example.test"],
      ["B1_RESPONSES_URL", "https://token@response.example.test"],
      ["B1_RESPONSES_URL", "https://response.example.test/?key=value"],
      ["B1_WORKER_TOKEN", "short"],
      ["B1_CODEX_BINARY", "./codex"],
      ["B1_WORKER_CONCURRENCY", "5"],
    ]) {
      const prior = process.env[key];
      vi.stubEnv(key, invalid);
      expect(getB1WorkerConfig).toThrow();
      vi.stubEnv(key, prior);
    }
  },
);

it("挂载配置同时约束页面接收方标识和实际执行地址，本地开发变量不能覆盖已挂载的处理方",
  /** 模拟工作台的 YAML 和独立执行进程的专用文件，核对接收方变更与密钥轮换的影响。 */
  (): void => {
    const execution = { baseUrl: "https://model.example.test/tenant/v1/", model: "shop-model" };
    const path = configFile(JSON.stringify({ b1: { execution } }));
    const workerPath = join(dirname(path), "worker.json");
    writeFileSync(workerPath, JSON.stringify(execution));
    vi.stubEnv("B1_WORKER_CONFIG_FILE", workerPath);
    vi.stubEnv("B1_EXECUTION_URL", "http://127.0.0.1:3000");
    vi.stubEnv("B1_CODEX_BINARY", "/opt/codex");
    vi.stubEnv("B1_WORKER_TOKEN", "a".repeat(48));
    vi.stubEnv("B1_RESPONSES_URL", "https://other.example.test");
    vi.stubEnv("B1_RESPONSES_MODEL", "other-model");
    vi.stubEnv("B1_RESPONSES_API_KEY", undefined);
    const processor = getServerRuntimeConfig().b1.processor;
    expect(processor).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/) });
    vi.stubEnv("B1_RESPONSES_API_KEY", "fixture");
    expect(getB1WorkerConfig()).toMatchObject({
      baseUrl: "https://model.example.test/tenant/v1", model: "shop-model", processorId: processor?.id,
    });
    vi.stubEnv("B1_RESPONSES_API_KEY", "rotated");
    expect(getB1WorkerConfig().processorId).toBe(processor?.id);
    writeFileSync(workerPath, JSON.stringify({ ...execution, model: "another" }));
    expect(getB1WorkerConfig().processorId).not.toBe(processor?.id);
  },
);

it("顾客入口地址文件仅允许显式挂载的绝对路径，不影响局域网开户配置",
  /** 运行时只固定文件位置，未部署网关的站点仍然沿用请求域名。 */
  (): void => {
    configFile("{}");
    vi.stubEnv("CUSTOMER_ORIGIN_FILE", "");
    expect(getServerRuntimeConfig().identity.customerOriginFile).toBe("");
    vi.stubEnv("CUSTOMER_ORIGIN_FILE", "origin");
    expect(() => getServerRuntimeConfig()).toThrow("CUSTOMER_ORIGIN_FILE");
    vi.stubEnv("CUSTOMER_ORIGIN_FILE", "/run/plaza-lan/origin");
    expect(getServerRuntimeConfig().identity).toMatchObject({
      customerOriginFile: "/run/plaza-lan/origin", customerPublicOrigin: "",
    });
  },
);
