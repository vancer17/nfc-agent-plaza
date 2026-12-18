/** 在独立回环端口启动生产构建，使用 Playwright 独立输出目录下的临时业务库。 */
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const outputDir = fileURLToPath(new URL("../test-results/local-accounts", import.meta.url));
const root = join(outputDir, "instance");
const baseURL = "http://127.0.0.1:3197";

export default defineConfig({
  testDir: ".",
  testMatch: "local-accounts.spec.ts",
  outputDir,
  workers: 1,
  reporter: "list",
  // 初始化过程包含一次性凭据，不录制表单及响应。
  use: { baseURL, trace: "off", video: "off", screenshot: "off" },
  webServer: {
    command: "node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3197",
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: baseURL + "/login",
    reuseExistingServer: false,
    env: {
      MERCHANT_ORIGIN: baseURL, MERCHANT_ACCESS_DIR: join(root, "accounts"), MERCHANT_DEMO: "0",
      SHOP_DATA_DIR: join(root, "shops"), A2_DATA_DIR: join(root, "media"),
      MONITOR_ACCESS_DIR: join(root, "accounts"), MONITOR_ORIGIN: baseURL, MONITOR_STREAM: "0",
      DEMO_MERCHANT_OWNER: "account-acceptance", DEMO_CONTENT_OWNER: "account-content",
      ALIBABA_API_KEY: "", B2_LLM_API_KEY: "", NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
