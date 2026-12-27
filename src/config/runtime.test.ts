/** 统一服务端配置契约：验证 YAML 挂载、环境覆盖、密钥隔离与错误端口拒绝。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getA2LianjingConfig, getServerRuntimeConfig, resetRuntimeConfigCache } from "./runtime";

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
