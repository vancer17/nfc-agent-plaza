/** 门店独立顾客入口验收；使用一次性数据库与固定测试端口。 */
import { defineConfig, devices } from "@playwright/test";

const testPort = process.env.CUSTOMER_E2E_PORT || "3127";
const baseURL = `http://localhost:${testPort}`;

export default defineConfig({
  testDir: ".",
  testMatch: "**/customer-storefront.spec.ts",
  timeout: 60_000,
  expect: { timeout: 12_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"], ["html", {
    open: "never",
    outputFolder: "../playwright-report/customer-storefront",
  }]],
  outputDir: "../test-results/customer-storefront",
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node e2e/start-server.mjs",
    // 给启动脚本留出关闭 Next 和清理本组临时数据库的时间。
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    cwd: process.cwd(),
    url: baseURL,
    env: {
      PLAYWRIGHT_PORT: testPort,
      CUSTOMER_PUBLIC_ORIGIN: baseURL,
    },
    reuseExistingServer: false,
    timeout: 90_000,
  },
});
