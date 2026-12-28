/** 端到端测试使用本次运行独享的门店、素材数据库，退出后回收临时目录。 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startB2Provider } from "./b2-provider.mjs";

const { provider, baseUrl } = await startB2Provider();
const root = mkdtempSync(join(tmpdir(), "agent-plaza-browser-"));
const require = createRequire(import.meta.url);
const child = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "dev", "--port", process.env.PLAYWRIGHT_PORT || "3100"], {
  stdio: "inherit",
  env: {
    ...process.env, SHOP_DATA_DIR: join(root, "shops"), A2_DATA_DIR: join(root, "a2"), ALIBABA_API_KEY: "",
    B2_LLM_API_KEY: "fixture", B2_LLM_BASE_URL: baseUrl, B2_LLM_MODEL: "test-b2",
    DEMO_MERCHANT_OWNER: "demo-e2e-merchant", DEMO_CONTENT_OWNER: "demo-e2e-content",
    B1_WORKER_TOKEN: "", B1_HOST_SHOP_ID: "", B1_HOST_DATASOURCE_ID: "", QWENPAW_DATA_API_TOKEN: "", B1_REME_SHOP_ID: "",
    B1_BAIDU_MAP_AK: "",
    A2_LIANJING_ENV_FILE: join(root, "no-live-account.env"),
    A2_LIANJING_BASE_URL: "", A2_LIANJING_USERNAME: "", A2_LIANJING_PASSWORD: "",
  },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => {
  provider.close();
  rmSync(root, { recursive: true, force: true });
  process.exitCode = code ?? 0;
});
