/** 单镜标定隔离验收。只运行独立回环工作台及测试进程，禁止加载日常开发环境的配置。 */
import { defineConfig } from "@playwright/test";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.CALIBRATION_LAB;
if (!root || !isAbsolute(root)) throw new Error("需要全新临时目录 CALIBRATION_LAB");
const video = process.env.CALIBRATION_VIDEO === "1";
const baseURL = video ? "http://127.0.0.1:3250" : "http://127.0.0.1:3249";
const accounts = join(root, "accounts");
export default defineConfig({
  testDir: ".", testMatch: "monitor-calibration.spec.ts", workers: 1, timeout: 460000,
  outputDir: "test-results/calibration", reporter: "list",
  use: { baseURL, screenshot: "off", trace: "off", video: "off", viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath: process.env.CALIBRATION_BROWSER } },
  webServer: {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: "http://127.0.0.1:3249/login", reuseExistingServer: false,
    command: 'mkdir -m 700 -- "$CALIBRATION_LAB" && exec node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3249',
    env: {
      MERCHANT_ORIGIN: baseURL, MERCHANT_ACCESS_DIR: accounts, MERCHANT_DEMO: "0",
      SHOP_DATA_DIR: join(root, "shops"), A2_DATA_DIR: join(root, "media"), MONITOR_STREAM: video ? "1" : "0",
      MONITOR_ACCESS_DIR: accounts, MONITOR_ORIGIN: baseURL, MONITOR_CALIBRATION_SOCKET: join(root, "calibration.sock"),
      NEXT_TELEMETRY_DISABLED: "1", ALIBABA_API_KEY: "", B2_LLM_API_KEY: "",
    },
  },
});
