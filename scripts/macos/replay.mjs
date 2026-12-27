/** Mac 离线客流。只向随机本机地址提供本次指定视频的预览与分析，不开放文件上传或任意路径。 */
// @ts-check
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const requirements = "scripts/macos/replay-requirements.txt";

/** 隔离回放子进程，不传入模型、站点、SSH 或经营资料等凭证。
 * @param {string} dir 回放私有目录 @returns {NodeJS.ProcessEnv} 子进程白名单 */
function environment(dir) {
  return {
    HOME: dir, PATH: process.env.PATH, TMPDIR: dir, LANG: "en_US.UTF-8",
    UV_PYTHON_INSTALL_DIR: join(dir, "python"), UV_CACHE_DIR: join(dir, "cache"),
    UV_PYTHON_BIN_DIR: join(dir, "bin"), UV_NO_CONFIG: "1", OPENVINO_TELEMETRY_DISABLED: "1",
  };
}

/** 按锁文件版本独立安装。安装成功后写就绪标志，后续使用无需联网。
 * @param {string} dir 私有目录 @param {AbortSignal} signal 中断信号 @returns {Promise<string>} 解释器绝对路径 */
async function install(dir, signal) {
  const version = createHash("sha256").update(await readFile(requirements)).digest("hex").slice(0, 16);
  const folder = join(dir, "vision-" + version);
  const python = join(folder, "bin", "python");
  const marker = join(folder, "installed");
  try {
    await access(marker);
    await access(python);
    return python;
  } catch {
    const opts = { env: environment(dir), signal, timeout: 600_000 };
    await run("uv", ["venv", "--allow-existing", "--managed-python", "--python", "3.13", folder], opts);
    await run("uv", ["pip", "install", "--python", python, "--only-binary", ":all:", "--require-hashes",
      "--strict", "--requirements", requirements], opts);
    await writeFile(marker, version, { mode: 0o600 });
    return python;
  }
}

/** 逐帧分析并透传浏览器背压。前端取消、关闭页面后中止下载或计算。
 * @param {string} file 本次本地视频 @param {string} dir 回放目录
 * @param {string} plan 门线和区域 @param {import("node:http").ServerResponse} response 浏览器结果流
 * @param {AbortSignal} signal 中止信号 @returns {Promise<void>} */
async function analyze(file, dir, plan, response, signal) {
  response.writeHead(200, { "Content-Type": "application/x-ndjson" });
  response.write(JSON.stringify({ status: "正在准备客流引擎，首次使用需要联网安装…" }) + "\n");
  try {
    const python = await install(dir, signal);
    const child = spawn(python, ["-B", "-m", "scripts.macos.replay", file, join(dir, "models")],
      { env: environment(dir), signal });
    const closed = new Promise(/** 仅传递退出状态，视频路径和内部错误不发给页面。 @param {(code: number|null) => void} resolve */
      (resolve, reject) => child.once("error", reject).once("close", resolve));
    child.stderr.pipe(process.stderr, { end: false });
    child.stdin.on("error", /** 提前退出交由退出码统一处理。 */ () => {});
    child.stdin.end(plan);
    const [code] = await Promise.all([closed, pipeline(child.stdout, response, { end: false, signal })]);
    if (code !== 0) throw new Error("回放进程中止");
  } catch (error) {
    if (!signal.aborted) {
      console.error("本地回放失败", error);
      response.write(JSON.stringify({ error: "分析中止。首次使用请检查网络和存储空间，确认已选择本地视频。" }) + "\n");
    }
  } finally { response.end(); }
}

/** 私有预览服务只接收带随机令牌的本机请求。无活动五分钟或显式关闭后释放。
 * @param {string} file Swift 文件选择器返回的绝对路径 @param {string} home 用户数据根目录
 * @returns {Promise<{url:string, close:()=>void, closed:Promise<void>}>} 本机地址及生命周期 */
export async function startReplay(file, home) {
  if (!isAbsolute(file) || !isAbsolute(home) || !(await stat(file)).isFile()) throw new Error("请选择本地视频");
  const dir = join(home, "replay");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = "/" + randomUUID() + "/";
  let host = "", last = Date.now();
  /** @type {AbortController | undefined} */
  let task;
  const server = createServer(/** 单机位回放，仅支持预览、激活、分析、关闭。 */ async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; connect-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (!host || req.headers.host !== host || !req.url?.startsWith(key) ||
      (req.headers.origin && req.headers.origin !== "http://" + host)) return res.writeHead(403).end();
    const route = req.url.slice(key.length);
    last = Date.now();
    try {
      if (req.method === "GET" && (route === "" || route === "ui")) {
        const asset = route ? "replay-ui.js" : "replay.html";
        const data = await readFile(join("scripts/macos", asset));
        return res.writeHead(200, { "Content-Type": (route ? "text/javascript" : "text/html") + "; charset=utf-8" }).end(data);
      }
      if (req.method === "GET" && route === "poster") {
        const { stdout } = await run("ffmpeg", ["-v", "error", "-nostdin", "-protocol_whitelist", "file,pipe",
          "-format_whitelist", "mov,matroska,webm", "-noautorotate", "-i", file, "-frames:v", "1",
          "-vf", "scale=1024:-2", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"],
        { encoding: "buffer", env: environment(dir), maxBuffer: 5_000_000, timeout: 20_000 });
        return res.writeHead(200, { "Content-Type": "image/jpeg" }).end(stdout);
      }
      if (req.method !== "POST" || req.headers.origin !== "http://" + host) return res.writeHead(403).end();
      if (route === "alive") return res.writeHead(204).end();
      if (route === "close") { res.writeHead(204).end(); close(); return; }
      if (route !== "run") return res.writeHead(404).end();
      req.setEncoding("utf8");
      let plan = "";
      for await (const chunk of req) {
        plan += chunk;
        if (plan.length > 65_536) return res.writeHead(413).end();
      }
      if (task) return res.writeHead(409).end();
      const current = new AbortController();
      task = current;
      res.once("close", /** 页面断开后停止本次任务。 */ () => current.abort());
      try { await analyze(file, dir, plan, res, current.signal); }
      finally { task = undefined; }
    } catch { res.writeHead(400).end(); }
  });
  /** 关闭本次会话，不停止正式工作台。 @returns {void} */
  function close() {
    task?.abort();
    server.close();
  }
  const timer = setInterval(/** 页面存活期间由心跳续期。 */ () => { if (Date.now() - last > 300_000) close(); }, 15_000);
  timer.unref();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const closed = once(server, "close").then(/** 回收闲置计时。 */ () => clearInterval(timer));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地预览启动失败");
  host = "127.0.0.1:" + address.port;
  return { url: "http://" + host + key, close, closed };
}

/** 从菜单栏进入回放，退出应用时连同子进程一并回收。
 * @param {string} file 视频 @param {string} home 用户数据根目录 @returns {Promise<void>} */
export async function replay(file, home) {
  const session = await startReplay(file, home);
  process.once("SIGTERM", session.close);
  try {
    await run("/usr/bin/open", [session.url], { env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" } });
    await session.closed;
  } finally {
    process.off("SIGTERM", session.close);
    session.close();
  }
}
