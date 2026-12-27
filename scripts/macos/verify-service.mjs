/** 直接验收生产包。使用本机临时端口、全新账号和隔离数据，退出后清理，不读取开发环境配置或真实凭证。 */
// @ts-check
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

assert(process.argv[2], "用法：node scripts/macos/verify-service.mjs <Resources> [AgentPlaza]");
const resources = resolve(process.argv[2]);
const app = process.argv[3] && resolve(process.argv[3]);
const node = app ? join(resources, "bin/node") : process.execPath;
const cwd = join(resources, "web");
const launcher = "scripts/macos/launcher.mjs";
for (const tool of app ? [app, node, join(resources, "bin/ffmpeg"), join(resources, "bin/ffprobe")] : [node]) await access(tool);
for (const file of [launcher, "server.js", "src/server/a1/review-writing/initial.md", "src/server/a1/review-writing/SKILL.md",
  "src/server/b2/review-reply/SKILL.md"]) await access(join(cwd, file));

/** 申请系统分配的回环端口，不尝试访问工作台默认端口。 @returns {Promise<number>} */
async function testPort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  assert(address && typeof address !== "string");
  return address.port;
}

const port = await testPort();
const origin = "http://127.0.0.1:" + port;
const home = await mkdtemp(join(tmpdir(), "Agent Plaza smoke "));
const env = {
  HOME: home, TMPDIR: home, PATH: app ? "/usr/bin:/bin:/usr/sbin:/sbin" : process.env.PATH,
  LANG: "en_US.UTF-8", PLAZA_DEMO_PORT: String(port), PLAZA_DEMO_HOME: home,
};
const credentials = { username: "test-" + randomUUID().slice(0, 10), password: randomUUID() };
let cookie = "";

/** 独立的同源会话。断言只打印路径和状态码，避免将响应中的口令、会话或恢复码写到日志。
 * @param {string} path 本机 API 路径 @param {number} expected 预期状态
 * @param {Record<string,unknown> | FormData} [body] 为空时 GET @returns {Promise<Response>} */
async function request(path, expected, body) {
  const headers = new Headers({ origin, cookie, connection: "close" });
  if (body && !(body instanceof FormData)) headers.set("content-type", "application/json");
  const result = await fetch(origin + path, {
    method: body ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(20_000),
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
  assert.equal(result.status, expected, path + " 返回 " + result.status);
  return result;
}

/** 保存测试账号的 Cookie。 @param {"login"|"register"} action 账号操作 @returns {Promise<void>} */
async function authenticate(action) {
  const register = action === "register";
  const response = await request("/api/auth/" + action, register ? 201 : 200,
    register ? { ...credentials, displayName: "安装验收" } : credentials);
  const value = response.headers.getSetCookie().find(/** 只保留商户会话。 */ item => item.startsWith("plaza_session="));
  assert(value, "缺少新会话");
  cookie = value.split(";")[0];
  await response.body?.cancel();
}

/** 必须以指定的状态完成维护操作。实例冲突须主动拒绝，超时或崩溃不算通过。
 * @param {"backup"|"restore"|"reset"|"serve"} command 操作 @param {boolean} [reject] 是否必须拒绝 @returns {void} */
function maintenance(command, reject = false) {
  const result = spawnSync(node, [launcher, command], { cwd, env, timeout: 15_000, killSignal: "SIGKILL" });
  if (result.error) throw result.error;
  assert.equal(result.status, reject ? 1 : 0, command + " 退出码不符合预期");
  if (reject) assert.match(result.stderr.toString(), /EEXIST|已在运行/);
}

/** 每阶段独立启动，在本实例 PID 和 API 都就绪后运行检查。只回收本测试启动的子进程。
 * @param {boolean} initial 是否应回到空库 @param {() => Promise<void>} check 运行中检查 @returns {Promise<void>} */
async function run(initial, check) {
  cookie = "";
  const child = spawn(app || node, app ? ["--smoke"] : [launcher, "serve"], { cwd, env, stdio: "inherit" });
  const exited = once(child, "exit");
  let checked = false;
  try {
    const state = join(home, "state.json");
    const deadline = Date.now() + 45_000;
    while (true) {
      assert(child.exitCode === null && !child.signalCode, "服务提前退出");
      assert(Date.now() < deadline, "服务启动超时");
      if (existsSync(state)) {
        const info = JSON.parse(await readFile(state, "utf8"));
        assert.equal(info.pid, child.pid, "服务实例不一致");
        assert(!info.capabilities.text && !info.capabilities.video && !info.capabilities.diagnosis, "空包不应携带服务凭证");
        try {
          const status = await (await request("/api/auth/session", 200)).json();
          assert.equal(status.setup, initial);
          assert.equal(status.canSetup, initial, "首个账号应能从本机直连注册");
          break;
        } catch (error) {
          if (!(error instanceof TypeError && error.cause && typeof error.cause === "object" &&
              "code" in error.cause && error.cause.code === "ECONNREFUSED")) throw error;
        }
      }
      await delay(120);
    }
    await check();
    checked = true;
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    const timer = setTimeout(/** 仅在退出超时时回收当前子进程。 */ () => child.kill("SIGKILL"), 10_000);
    try {
      const [code, signal] = await exited;
      // Next 正常收取 SIGTERM 后以 128 + 15 退出，失败时保留原始请求断言。
      if (checked) assert(code === 0 || code === 143 || signal === "SIGTERM", "服务没有正常停止");
    } finally { clearTimeout(timer); }
  }
  assert(!existsSync(join(home, ".service.pid")) && !existsSync(join(home, "state.json")), "停止后服务锁仍存在");
}

const shops = "/api/merchant/shops";
let id = "", photo = "";

/** 从新会话读取同一家门店和转码照片，核查重启及快照恢复后数据保真。 @returns {Promise<void>} */
async function restored() {
  await authenticate("login");
  const listing = await (await request(shops, 200)).json();
  assert.equal(listing.shops.length, 1);
  assert.equal(listing.shops[0].merchant.id, id);
  const image = await request(shops + "/" + id + "/photos/" + photo, 200);
  assert.match(image.headers.get("content-type") || "", /^image\/webp/);
  assert.equal(Buffer.from(await image.arrayBuffer()).toString("ascii", 8, 12), "WEBP");
}

try {
  await run(true, /** 验证初始数据、单实例锁、管理权限与 FFmpeg 实际上传。 */ async () => {
    maintenance("serve", true);
    maintenance("reset", true);
    assert.match(await (await request("/login", 200)).text(), /演示数据保存在这台 Mac/);
    await (await request(shops, 401)).body?.cancel();
    await authenticate("register");
    assert.equal((await (await request(shops, 200)).json()).shops.length, 0, "新安装应为零门店");
    const result = await (await request(shops, 201, { name: "演示门店", category: "other" })).json();
    id = result.shop.merchant.id;
    const workspace = await (await request("/api/b2/workspace?tab=history", 200)).json();
    assert.equal(workspace.currentShop.id, id);
    assert.deepEqual([workspace.historyCount, workspace.pendingCount, workspace.tasks.length], [0, 0, 0]);
    const form = new FormData();
    form.set("file", new Blob([await readFile(join(cwd, "public/a2/beef.webp"))], { type: "image/webp" }), "sample.webp");
    photo = (await (await request(shops + "/" + id + "/photos", 201, form)).json()).photo.id;
    assert(id && photo);
  });
  console.log("首启、空库、单实例、账号注册和门店图片转码通过");
  await run(false, restored);
  maintenance("backup");
  maintenance("reset");
  await run(true, /** 重置后的数据库不保留旧账号。 */ async () => {
    await (await request("/api/auth/login", 401, credentials)).body?.cancel();
  });
  maintenance("restore");
  await run(false, restored);
  console.log("重启、备份、重置、恢复及停止通过");
} finally {
  await rm(home, { recursive: true, force: true });
}
