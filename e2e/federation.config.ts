/** 互联双端浏览器验收。每个工作台有独立账号库、门店数据和节点套接字，不记录邀请或表单。 */
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { isAbsolute, join } from "node:path";

const root = process.env.FEDERATION_TEST_ROOT;
if (!root || !isAbsolute(root)) throw new Error("需要隔离的双节点测试根目录");
const workdir = fileURLToPath(new URL("../", import.meta.url));
const outputDir = join(root, "browser");

export default defineConfig({
  testDir: ".", testMatch: "federation.spec.ts", outputDir,
  timeout: 80000, workers: 1, reporter: "list", use: { screenshot: "off", trace: "off", video: "off" },
  webServer: ["A", "B"].map(/** 两端均使用构建后的应用，只绑定回环地址。 */ (node, index) => {
    const port = 3227 + index;
    const origin = "http://127.0.0.1:" + port;
    const instance = join(outputDir, node);
    return {
      command: "node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port " + port,
      cwd: workdir, url: origin + "/login", reuseExistingServer: false,
      env: {
        MERCHANT_ORIGIN: origin, MERCHANT_ACCESS_DIR: join(instance, "accounts"), MERCHANT_DEMO: "0",
        MERCHANT_FEDERATION_SOCKET: join(root, node, "web.sock"), SHOP_DATA_DIR: join(instance, "shops"),
        MONITOR_ORIGIN: origin, MONITOR_ACCESS_DIR: join(instance, "accounts"),
        A2_DATA_DIR: join(instance, "media"), DEMO_MERCHANT_OWNER: "demo-merchant",
        NEXT_TELEMETRY_DISABLED: "1", ALIBABA_API_KEY: "", B2_LLM_API_KEY: "",
      },
    };
  }),
});
