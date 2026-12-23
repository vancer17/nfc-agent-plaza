/** 门店工作台媒体网关。仅开放 WebRTC 媒体端口，信令由同机 Next.js 验权后代理。 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayAccess, mediaPath, readPrivateConfig } from "../../src/server/monitor/config.ts";

/** 只有本机经过认证的播放请求才能按需拉流。临时配置生命周期与子进程一致。 */
async function run() {
  const { accessKey, sources } = await readPrivateConfig();
  if (!sources.length) throw new Error("尚未登记视频源");
  const { address, user, password } = gatewayAccess(accessKey);
  const paths = {};
  for (const src of sources) {
    for (const quality of ["main", "sub"]) {
      if (src[quality]) paths[mediaPath(src.shopId, src.id, quality)] = {
        source: src[quality], sourceOnDemand: true, rtspTransport: "tcp", sourceOnDemandCloseAfter: "5s",
      };
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "plaza-media-"));
  try {
    const file = join(dir, "mediamtx.yml");
    await writeFile(file, JSON.stringify({
      logLevel: "error", rtmp: false, srt: false, hls: false, moq: false, webrtc: true,
      // 分析进程在回环接口上以只读账号复用同一上游，只允许 TCP，避免开放额外的媒体端口。
      rtsp: true, rtspAddress: "127.0.0.1:18554", rtspTransports: ["tcp"],
      webrtcAddress: address, webrtcAdditionalHosts: ["127.0.0.1"], webrtcLocalUDPAddress: ":18189",
      webrtcLocalTCPAddress: ":18189", paths,
      authInternalUsers: [{ user, pass: password, ips: ["127.0.0.1"], permissions: [{ action: "read" }] }],
    }), { mode: 0o600 });
    // 避免上游组件把带鉴权的媒体地址输出到控制台，禁止继承 MTX_* 覆盖访问边界。
    const installed = join(homedir(), ".local/share/nfc-agent-plaza/mediamtx-v1.23.0/mediamtx");
    const binary = process.env.MONITOR_MEDIAMTX_BIN || (existsSync(installed) ? installed : "mediamtx");
    const child = spawn(binary, [file], {
      env: { PATH: process.env.PATH }, stdio: "ignore",
    });
    for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => child.kill(signal));
    child.on("spawn", () => console.info("正在启动本机监控网关，已登记 %d 个机位。", sources.length));
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code) throw new Error("网关退出");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

run().catch(() => {
  console.error("监控网关启动失败。请检查私有配置、MediaMTX v1.23.0 路径、18889、18554 和 18189 端口。");
  process.exitCode = 1;
});
