/** 门店顾客改造的定向回归：保持原有手机/桌面项目尺寸，使用一次性数据。 */
import { defineConfig, devices } from "@playwright/test";

const testPort = process.env.CUSTOMER_E2E_PORT || "3127";
const baseURL = `http://localhost:${testPort}`;

export default defineConfig({
  testDir: ".",
  timeout: 45_000,
  expect: { timeout: 12_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  updateSnapshots: "none",
  snapshotPathTemplate: "{testDir}/{testFilePath}-snapshots/{arg}-{projectName}-{platform}{ext}",
  reporter: [["list"], ["html", {
    open: "never",
    outputFolder: "../playwright-report/customer-regression",
  }]],
  outputDir: "../test-results/customer-regression",
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    {
      name: "chromium-mobile",
      testMatch: ["**/a1.spec.ts", "**/a2.spec.ts", "**/a3.spec.ts"],
      use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, reducedMotion: "reduce" },
    },
    {
      name: "chromium-desktop",
      testMatch: ["**/store-photos.spec.ts", "**/shop-onboarding.spec.ts"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" },
    },
    {
      name: "customer-storefront",
      testMatch: "**/customer-storefront.spec.ts",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, reducedMotion: "reduce" },
    },
  ],
  webServer: {
    command: "node e2e/start-server.mjs",
    // 给启动脚本留出关闭 Next 和清理本组临时数据库的时间。
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    cwd: process.cwd(),
    url: baseURL,
    env: { PLAYWRIGHT_PORT: testPort, CUSTOMER_PUBLIC_ORIGIN: baseURL },
    reuseExistingServer: false,
    timeout: 90_000,
  },
});
