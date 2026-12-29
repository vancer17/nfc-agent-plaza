/**
 * Playwright 端到端与视觉回归配置。
 *
 * 自动启动隔离数据的测试服务，模型回复由浏览器测试自行拦截。
 */
import { defineConfig, devices } from "@playwright/test";

// npm 入口分两次启动独立数据库。直接运行 Playwright 时保留单次运行的空库前置约束。
const phase = process.env.PLAZA_E2E_GROUP;
const group = phase === "empty" || phase === "write" ? phase : undefined;
const empty = group === "empty";
const basePort = Number(process.env.PLAYWRIGHT_PORT || "3100");
const testPort = String(empty ? basePort + 1 : basePort);
const writeDependencies = group || phase === "list" ? [] : ["empty-registry"];
const baseURL = `http://localhost:${testPort}`;

export default defineConfig({
  testDir: "./e2e",
  // 保留各项目名称供 --project 筛选，仅让本组场景进入当前数据库。
  testIgnore: empty ? "**/*" : [],
  timeout: 30_000,
  fullyParallel: false,
  // 写入场景共用一个测试实例，串行运行以隔离门店状态和媒体任务。
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  updateSnapshots: "none",
  outputDir: group ? "test-results/" + group : "test-results",
  reporter: [["list"], ["html", { open: "never", outputFolder: group ? "playwright-report/" + group : "playwright-report" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 390, height: 844 },
  },
  projects: [
    {
      name: "demo-context",
      dependencies: writeDependencies,
      testMatch: "**/demo-context.spec.ts",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" },
    },
    {
      name: "empty-registry",
      testIgnore: group === "write" ? "**/*" : [],
      testMatch: "**/b-end.spec.ts",
      grep: /未登记门店的工作台与应用均为空/,
      snapshotPathTemplate: "{testDir}/{testFilePath}-snapshots/{arg}-chromium-desktop-{platform}{ext}",
      use: { ...devices["Desktop Chrome"], viewport: {width: 1440, height: 1000}, reducedMotion: "reduce" },
    },
    {
      name: "chromium-mobile",
      dependencies: writeDependencies,
      testMatch: ["**/review-targets.spec.ts", "**/a1.spec.ts", "**/a2.spec.ts", "**/a3.spec.ts", "**/c1.spec.ts", "**/b1-media.spec.ts", "**/b2.spec.ts"],
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 390, height: 844 },
        reducedMotion: "reduce",
      },
    },
    {
      name: "chromium-desktop",
      dependencies: writeDependencies,
      grepInvert: /未登记门店的工作台与应用均为空/,
      testMatch: ["**/review-targets.spec.ts", "**/b1-media.spec.ts", "**/b-end.spec.ts", "**/shop-onboarding.spec.ts", "**/store-photos.spec.ts", "**/store-materials.spec.ts", "**/shop-map-pin.spec.ts", "**/baidu-shop-map.spec.ts", "**/b2.spec.ts"],
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 1000 },
        reducedMotion: "reduce",
      },
    },
  ],
  webServer: !empty && process.env.PLAYWRIGHT_EXTERNAL_SERVER === "1" ? undefined : {
    command: "node e2e/start-server.mjs",
    // 给启动脚本留出关闭 Next 和清理本组临时数据库的时间。
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    url: baseURL,
    env: { PLAYWRIGHT_PORT: testPort, CUSTOMER_PUBLIC_ORIGIN: baseURL },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
