/**
 * AI 应用工厂专用原生执行入口。仅在私有共享目录内转接单轮 stdio，
 * 不加载工作台配置、门店数据或密钥，不在网络接口上监听。
 */
import { once } from "node:events";
import { lstatSync } from "node:fs";
import { lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { sqlBuildMs } from "../../src/config/factory-sql-budget.ts";
import { checkSandboxDirectory, launchAppServer } from "../../src/server/b1/app-server.ts";

/** 异常退出会遗留控制套接字。只移除当前用户拥有、确定没有监听者的旧套接字。 */
async function cleanControl(path: string): Promise<void> {
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (!previous) return;
  if (!previous.isSocket() || previous.uid !== process.getuid?.()) throw new Error("控制路径被占用");
  const probe = createConnection(path);
  try {
    await once(probe, "connect", { signal: AbortSignal.timeout(2000) });
    throw new Error("工厂沙箱已在运行");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ECONNREFUSED")) throw error;
    const stale = await lstat(path);
    if (previous.ino !== stale.ino || previous.dev !== stale.dev) throw new Error("控制路径已被替换");
    await unlink(path);
  } finally {
    probe.destroy();
  }
}

/** 接收一个固定长度的轮次目录名，校验后把余下字节交由原生进程。 */
function bridge(socket: Socket, root: string, slots: Set<Socket>): void {
  // 控制连接和正在回收的进程共用两个执行槽，断连后必须等子进程退出才释放。
  if (slots.size >= 2) {
    socket.destroy();
    return;
  }
  slots.add(socket);
  let child: ReturnType<typeof launchAppServer> | undefined;
  let timer = setTimeout(stop, 3000);

  /** 无论哪一端中断，均关闭双向管道。子进程随控制连接结束强制回收。 */
  function stop(): void {
    clearTimeout(timer);
    socket.destroy();
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }

  /** 轮次目录和模型代理必须是共享目录下由当前用户创建的真实目录与套接字。 */
  async function start(name: string): Promise<void> {
    if (!/^b1-app-[a-zA-Z0-9]{6}$/.test(name)) throw new Error("无效的沙箱轮次");
    const dir = join(root, name), provider = join(dir, "provider.sock");
    const folder = await lstat(dir);
    if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077)) {
      throw new Error("沙箱轮次目录不可用");
    }
    const file = await lstat(provider);
    if (!file.isSocket() || file.uid !== process.getuid?.()) throw new Error("模型套接字不可用");
    if (socket.destroyed) return;
    clearTimeout(timer);
    // 略晚于工厂最长开发回合的业务超时，给原生中断协议留出收尾时间。
    timer = setTimeout(stop, sqlBuildMs + 5000);
    child = launchAppServer("/opt/codex/codex", provider);
    child.once("close",
      /** 包含启动失败的终态。清理连接并归还执行槽。 */
      (): void => { slots.delete(socket); stop(); },
    );
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.resume();
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  }

  /** 只消费首部，允许拆包或与首条 RPC 合包。校验期间依靠流的背压限制缓存。 */
  function readHeader(): void {
    const header: Buffer | null = socket.read("b1-app-XXXXXX".length);
    if (!header) return;
    socket.off("readable", readHeader);
    start(header.toString("utf8")).catch(stop);
  }
  socket.on("error", stop);
  socket.once("close",
    /** 尚未启动子进程的握手失败与超时可以立即归还执行槽。 */
    (): void => { if (!child) slots.delete(socket); stop(); },
  );
  socket.on("readable", readHeader);
}

/** 启动独占控制监听。停止时拒绝新连接，并取消本容器所有在途原生线程。 */
export async function startFactorySandbox(directory: string, signal: AbortSignal): Promise<Server> {
  await checkSandboxDirectory(directory);
  const path = join(directory, "control.sock");
  await cleanControl(path);
  signal.throwIfAborted();
  const slots = new Set<Socket>();
  const server = createServer(
    /** 每个连接只代表一次原生会话，不接收文件路径、命令参数或运行环境。 */
    (socket: Socket): void => bridge(socket, directory, slots),
  );
  server.listen(path);
  await once(server, "listening");
  /** 关闭监听并回收未完成的握手、原生会话及其管道。 */
  function shutdown(): void {
    server.close();
    for (const socket of slots) socket.destroy();
  }
  if (signal.aborted) shutdown();
  else signal.addEventListener("abort", shutdown, { once: true });
  return server;
}

if (import.meta.main) {
  const shutdown = new AbortController();
  /** 容器停止时触发受控回收，避免遗留本轮的隔离进程。 */
  function stop(): void { shutdown.abort(); }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await startFactorySandbox("/run/factory", shutdown.signal);
    console.info("[应用工厂] 原生沙箱已启动");
  } catch {
    console.error("[应用工厂] 原生沙箱启动失败，请检查共享目录及控制套接字");
    process.exitCode = 1;
  }
}
