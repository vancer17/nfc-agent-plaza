// @ts-check
/** 本地 Playwright 入口。空库与写入测试串行启动各自的 Next 进程，复用编译缓存。 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
const args = process.argv.slice(2);

/**
 * 原样转发用户参数，任一组失败即向 npm 返回失败。
 * @param {string} [group] 独立的数据分组，省略时使用调用方的配置。
 * @returns {void}
 */
function run(group) {
  const result = spawnSync(process.execPath, [cli, "test", ...args], {
    stdio: "inherit",
    env: group ? { ...process.env, PLAZA_E2E_GROUP: group } : process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// 单次列举、帮助、交互模式及独立配置交由 Playwright 直接处理。
if (args.some(/** 识别不应分组的命令行选项。 */ arg => /^(?:--list|--help|-h|--ui|--config|-c)(?:=|$)/.test(arg))) {
  run();
} else {
  // 由 Playwright 自身解析文件名、项目和 grep，空筛选照常报错，单组选测不启动另一个服务。
  const selection = spawnSync(process.execPath, [cli, "test", ...args, "--list", "--reporter=json"], {
    encoding: "utf8",
    env: { ...process.env, PLAZA_E2E_GROUP: "list", PLAYWRIGHT_JSON_OUTPUT_FILE: "", PLAYWRIGHT_JSON_OUTPUT_NAME: "" },
  });
  if (selection.error) throw selection.error;
  if (selection.status !== 0) {
    const message = selection.stderr || JSON.parse(selection.stdout).errors
      .map(/** 提取 Playwright 的筛选失败原因。 */ (/** @type {{message: string}} */ error) => error.message).join("\n");
    console.error(message);
    process.exit(selection.status ?? 1);
  }
  /** @type {Set<string>} */
  const groups = new Set();
  JSON.parse(selection.stdout, /** 遍历所有嵌套测试套件，仅收集实际命中的项目。 */ (key, value) => {
    if (key === "projectName") groups.add(value === "empty-registry" ? "empty" : "write");
    return value;
  });
  if (groups.has("empty")) run("empty");
  if (groups.has("write")) run("write");
}
