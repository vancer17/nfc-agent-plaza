/** 同一路径共享摄像机上游。WebRTC 预览与仅限本机的 RTSP 分析订阅独立管理。 */
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gatewayAccess, mediaPath, readPrivateConfig } from "../../src/server/monitor/config.ts";
import { getServerRuntimeConfig } from "../../src/config/runtime.ts";

// 边缘盒子仅通告当前门店的一个媒体地址。内部信令和分析仍走回环。
const mediaBind = process.env.MONITOR_WEBRTC_BIND;
if (mediaBind && (!isIPv4(mediaBind) || !/^(10[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|192[.]168[.])/.test(mediaBind))) {
  throw new Error("监控媒体绑定必须是门店私网 IPv4。");
}

// 限制子进程环境，避免继承 MTX_* 覆盖本机的监听和读取范围。
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

/** 只把实际启用的媒体路径交给网关。改名、换位和标定均不改变网关配置。 */
async function configuration() {
  const monitor = getServerRuntimeConfig().monitor;
  const { accessKey, sources } = await readPrivateConfig(monitor.privateConfigPath);
  const { address, user, password } = gatewayAccess(
    accessKey,
    `${monitor.gatewayHost}:${monitor.gatewaySignalingPort}`,
  );
  // 现场单机部署可限制 ICE 候选与媒体监听范围。普通门店仍允许网段内的授权浏览器直连。
  const mediaHost = mediaBind || (monitor.webrtcLoopback ? monitor.gatewayHost : "");
  const media = `${mediaHost}:${monitor.gatewayMediaPort}`;
  /** @type {Record<string, {source:string, sourceOnDemand:boolean, rtspTransport:string, sourceOnDemandCloseAfter:string}>} 已登记的媒体路径。 */
  const paths = {};
  const readers = [];
  for (const src of sources) {
    if (!src.enabled) continue;
    for (const quality of /** @type {const} */ (["main", "sub"])) {
      if (!src[quality]) continue;
      const path = mediaPath(src.shopId, src.id, quality);
      paths[path] = {
        source: src[quality], sourceOnDemand: true, rtspTransport: "tcp", sourceOnDemandCloseAfter: "5s",
      };
      // 分析凭据绑定路径与实际地址，源替换后新读者不能误连尚未重启的旧网关。
      readers.push({
        user: "vision-" + createHash("sha256").update(path).digest("hex").slice(0, 24),
        pass: createHmac("sha256", accessKey).update("monitor/analytics/rtsp/" + path + "\n" + src[quality]).digest("hex"),
        ips: ["127.0.0.1"], permissions: [{ action: "read", path }],
      });
    }
  }
  return JSON.stringify({
    logLevel: "error", rtsp: true, rtspAddress: `${monitor.gatewayHost}:${monitor.gatewayRtspPort}`, rtspTransports: ["tcp"],
    rtmp: false, srt: false, hls: false, moq: false, webrtc: true,
    webrtcAddress: address, webrtcAdditionalHosts: [mediaHost || "127.0.0.1"], webrtcIPsFromInterfaces: !mediaHost,
    webrtcLocalUDPAddress: media, webrtcLocalTCPAddress: media, paths,
    authInternalUsers: [{ user, pass: password, ips: ["127.0.0.1"], permissions: [{ action: "read" }] }, ...readers],
  });
}

/**
 * 仅在清单影响取流时替换配置，交由 MediaMTX 热加载。校验失败保留上一份，按周期重试。
 * @param {string} binary
 * @param {string} file
 * @param {string} current
 * @param {AbortSignal} signal
 */
async function refresh(binary, file, current, signal) {
  let failed = false;
  try {
    while (!signal.aborted) {
      await delay(3000, undefined, { signal });
      try {
        const next = await configuration();
        if (next !== current) {
          const temp = file + ".next.yml";
          await writeFile(temp, next, { mode: 0o600 });
          await promisify(execFile)(binary, ["--validate-conf=" + temp], { timeout: 6000, env, signal });
          await rename(temp, file);
          current = next;
          console.info("本机媒体路径已更新。");
        }
        failed = false;
      } catch {
        if (!failed && !signal.aborted) console.warn("暂时无法更新媒体路径，稍后重试。");
        failed = true;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** 由网关进程负责清单刷新，进程退出时一并结束刷新并清理临时配置。 */
async function run() {
  const current = await configuration();
  const dir = await mkdtemp(join(tmpdir(), "plaza-media-"));
  try {
    const file = join(dir, "mediamtx.yml");
    await writeFile(file, current, { mode: 0o600 });
    // 避免上游组件把带鉴权的媒体地址输出到控制台，禁止继承 MTX_* 覆盖访问边界。
    const installed = join(homedir(), ".local/share/nfc-agent-plaza/mediamtx-v1.23.0",
      process.platform === "win32" ? "mediamtx.exe" : "mediamtx");
    const binary = process.env.MONITOR_MEDIAMTX_BIN || (existsSync(installed) ? installed : "mediamtx");
    const child = spawn(binary, [file], { env, stdio: "ignore" });
    const stop = new AbortController();
    for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT"])) {
      process.once(signal, /** 停止加载清单并通知媒体进程退出。 */ () => {
        stop.abort();
        child.kill(signal);
      });
    }
    child.on("spawn", () => console.info("正在启动本机监控网关。"));
    const updates = refresh(binary, file, current, stop.signal);
    try {
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (code) throw new Error("网关退出");
    } finally {
      stop.abort();
      await updates;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

run().catch(() => {
  console.error("监控网关启动失败。请检查私有配置、MediaMTX v1.23.0 路径与 monitor.gateway 各端口。");
  process.exitCode = 1;
});
