/** 让回放和常驻服务与工作台共用环境文件、工作目录及按平台选择的独立 Python 环境。 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const [mode, ...args] = process.argv.slice(2);
if (!["service", "replay"].includes(mode)) throw new Error("无效分析命令");
const python = process.env.MONITOR_PYTHON || resolve(".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const child = spawn(python, ["-B", "-m", "scripts.monitor.vision." + mode, ...args], {
  stdio: "inherit", windowsHide: true,
  // 不把工作台其他服务的密钥透传至视觉进程。
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|APPDATA|LOCALAPPDATA|TMP|TEMP|TMPDIR|LANG|LC_ALL|LD_LIBRARY_PATH|SHOP_DATA_DIR|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(name))),
});
for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT"])) {
  process.once(signal, /** 仅结束本任务创建的分析子进程。 */ () => child.kill(signal));
}
child.on("error", () => {
  console.error("无法运行视觉服务。请先创建 .venv 或指定 MONITOR_PYTHON。");
  process.exitCode = 1;
});
child.on("close", (code, signal) => { process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1); });
