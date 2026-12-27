/** 演示版单实例入口。配置、快照与可替换的本地业务目录分开，服务直接运行独立构建。 */
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { z } from "zod";
import { mediaDefaults, mediaEnvironment } from "./media.mjs";
import { address, startLan } from "./lan.mjs";

process.umask(0o077);
const root = process.env.PLAZA_DEMO_HOME || join(homedir(), "Library/Application Support/Agent Plaza");
const resources = resolve("..");
const data = join(root, "data");
const backup = join(root, "snapshot");
const state = join(root, "state.json");
const settings = join(root, "settings.json");
const lock = join(root, ".service.pid");
const action = process.argv[2];
const defaults = { lanEnabled: false, lanAddress: "", media: mediaDefaults };
const schema = z.strictObject({ lanEnabled: z.boolean(), lanAddress: z.string(), media: z.unknown() });

/** 用同一目录的原子替换避免中断后读取不完整配置。@param {string} path 目标文件 @param {unknown} value 内容 */
function save(path, value) {
  const next = path + "." + process.pid;
  writeFileSync(next, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(next, path);
}

/** 维护和服务互斥。只有确定旧进程已退出后才清理它留下的文件。 */
function ownInstance() {
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") rmSync(lock); else throw error; }
  }
  const fd = openSync(lock, "wx", 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  process.on("exit", /** 下次启动需重新获取锁。 */ () => {
    rmSync(state, { force: true });
    rmSync(lock, { force: true });
  });
}

/** 在停机状态构建完整副本后切换目录，保留 SQLite 伴随文件。中断时可由下次启动恢复。
 * @param {string} dest 当前目录 @param {string} [source] 不提供表示恢复空库 */
function replaceTree(dest, source) {
  const next = dest + ".incoming";
  const old = dest + ".previous";
  rmSync(next, { recursive: true, force: true });
  if (source) cpSync(source, next, {
    recursive: true, verbatimSymlinks: true,
    filter: /** 不让快照引用演示目录以外的内容。 */ path => {
      if (lstatSync(path).isSymbolicLink()) throw new Error("快照不可包含符号链接");
      return true;
    },
  });
  else mkdirSync(next);
  if (existsSync(dest)) renameSync(dest, old);
  try { renameSync(next, dest); }
  catch (error) { if (existsSync(old)) renameSync(old, dest); throw error; }
  rmSync(old, { recursive: true, force: true });
}

/** 在当前进程内启动服务，让信号、托管任务和目录锁拥有同一生命周期。 */
async function main() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const cutout = join(root, "cutout/bin");
  process.env.PATH = [join(resources, "bin"), ...(existsSync(join(cutout, "python3")) ? [cutout] : []), process.env.PATH].join(":");
  if (action === "replay" && process.argv[3]) {
    const { replay } = await import("./replay.mjs");
    return replay(process.argv[3], root);
  }
  ownInstance();
  for (const folder of [data, backup]) {
    const previous = folder + ".previous";
    if (existsSync(previous)) {
      if (existsSync(folder)) rmSync(previous, { recursive: true });
      else renameSync(previous, folder);
    }
  }
  if (!existsSync(settings)) save(settings, defaults);
  if (action === "backup") return replaceTree(backup, data);
  if (action === "restore") return replaceTree(data, backup);
  if (action === "reset") return replaceTree(data);
  const config = schema.parse(JSON.parse(readFileSync(settings, "utf8")));
  if (action === "lan-on" || action === "lan-off") {
    if (action === "lan-on") address(config.lanAddress);
    return save(settings, { ...config, lanEnabled: action === "lan-on" });
  }
  if (action !== "serve") throw new Error("未知操作");
  const port = Number(process.env.PLAZA_DEMO_PORT || 3189);
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  await new Promise(/** 端口不可用时不得打开其他服务。 */ resolveClosed => server.close(resolveClosed));
  const media = mediaEnvironment(resources, root, config.media);
  let lanUrl = "";
  if (config.lanEnabled) {
    try { lanUrl = (await startLan(root, address(config.lanAddress), port)).origin; }
    catch { console.warn("手机访问未能启动，请检查局域网与端口 3190。"); }
  }
  const ai = Boolean(process.env.ALIBABA_API_KEY);
  const { HOME, USER, LOGNAME, TMPDIR, LANG, PATH, ALIBABA_API_KEY, B1_BAIDU_MAP_AK } = process.env;
  // 独立环境避免开发机模型、数据库或原账号混入首次启动。
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    HOME, USER: USER || "", LOGNAME: LOGNAME || "", LANG: LANG || "en_US.UTF-8",
    PATH, TMPDIR: TMPDIR || "/tmp", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
    PLAZA_MACOS_DEMO: "1", HOSTNAME: "127.0.0.1", PORT: String(port), CUSTOMER_PUBLIC_ORIGIN: lanUrl,
    ALIBABA_API_KEY: ALIBABA_API_KEY || "", B1_BAIDU_MAP_AK: B1_BAIDU_MAP_AK || "",
    SHOP_DATA_DIR: join(data, "shop-data"), A2_DATA_DIR: join(data, "a2-data"),
    A2_CUTOUT_RUNTIME: join(root, "cutout"), ...media,
  });
  save(state, { pid: process.pid, lanUrl: lanUrl || undefined, lanEnabled: config.lanEnabled,
    capabilities: { text: ai, vision: ai, reply: ai, video: !!media.A2_LIANJING_BASE_URL,
      diagnosis: !!media.QWENPAW_DATA_API_TOKEN, replay: existsSync(join(resources, "bin/uv")) } });
  await import(new URL("../../server.js", import.meta.url).href);
}

try { await main(); }
catch (error) {
  // 配置或上游异常可能含口令，仅写入操作名和系统错误码。
  console.error("演示服务执行失败", action, error.code || error.name);
  process.exit(1);
}
