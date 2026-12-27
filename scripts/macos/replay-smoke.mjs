/** 安装后在空目录用合成视频运行真实 CPU 模型与统计引擎，禁止接入现场门店或摄像头。 */
// @ts-check
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { startReplay } from "./replay.mjs";

const home = process.env.PLAZA_DEMO_HOME;
assert(home);
await mkdir(home, { recursive: true, mode: 0o700 });
const file = join(home, "smoke.mp4");
execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
  "testsrc2=size=640x360:rate=20", "-t", "1", "-c:v", "mpeg4", file]);
try { await replayTest(file, home); }
finally { await rm(file, { force: true }); }

/** 覆盖首帧、浏览器来源限制、解码及多边形观测。
 * @param {string} file 合成 MP4 @param {string} dir 本次安装数据根目录 @returns {Promise<void>} */
async function replayTest(file, dir) {
  const session = await startReplay(file, dir);
  try {
    const { url } = session;
    const origin = new URL(url).origin;
    assert.equal((await fetch(origin + "/poster")).status, 403);
    assert.equal((await fetch(url + "run", { method: "POST", headers: { origin: "https://example.org" } })).status, 403);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url + "ui")).status, 200);
    const image = await fetch(url + "poster");
    assert.equal(image.status, 200);
    assert.equal(Buffer.from(await image.arrayBuffer()).readUInt16BE(), 0xffd8);
    const result = await fetch(url + "run", { method: "POST", headers: { origin },
      body: JSON.stringify({ zones: [{ key: "sample", polygon: [[0, 0], [1, 0], [1, 1]] }] }) });
    assert(result.ok);
    const lines = (await result.text()).trim().split("\n").map(/** 只读本地测试输出。 */ row => JSON.parse(row));
    assert(lines.at(-1)?.done);
    const last = lines.at(-2);
    assert(last.seconds > 0 && last.heat.validSeconds > 0);
    assert.equal(last.summary.zones[0].key, "sample");
    console.log("客流回放烟测通过");
  } finally { session.close(); await session.closed; }
}
