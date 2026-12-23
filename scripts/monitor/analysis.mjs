/** 门店 CPU 分析入口。私有配置在启动时转换为本机只读网关凭据和已授权路径，使用标准输入交给 Python。 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { analysisSocket, gatewayAccess, mediaPath, readPrivateConfig } from "../../src/server/monitor/config.ts";

/** 沿用网关的运行账号与数据目录，子进程无需接触摄像头原始地址。 */
async function start() {
  const { accessKey, sources } = await readPrivateConfig();
  const { user, password } = gatewayAccess(accessKey);
  const directory = join(homedir(), ".local/share/nfc-agent-plaza/monitor-ai");
  const worker = spawn(join(directory, "venv/bin/python"), ["-u", "scripts/monitor/worker.py"], {
    env: { PATH: process.env.PATH, HOME: homedir(), OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" },
    stdio: ["pipe", "inherit", "inherit"],
  });
  worker.stdin.on("error", () => worker.kill());
  worker.stdin.end(JSON.stringify({
    user, password, socket: analysisSocket(), model: join(directory, "yolox_tiny.onnx"),
    paths: sources.map(s => mediaPath(s.shopId, s.id, "main")),
  }));
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => worker.kill(signal));
  const code = await new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.once("close", resolve);
  });
  if (code) throw new Error("分析进程异常退出");
}

start().catch(() => {
  console.error("无法启动门店分析，请检查 npm run monitor:ai:install、私有配置和运行目录权限。");
  process.exitCode = 1;
});
