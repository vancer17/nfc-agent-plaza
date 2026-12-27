/** 对实际安装资源做独立验收。仅使用合成色块和本地 HTML，禁止使用现场配置、账号和历史业务。 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { mediaEnvironment } from "./media.mjs";

const resources = resolve(process.argv[2]);
const scratch = mkdtempSync("/tmp/plaza-media-");
const web = join(resources, "web");
const bin = join(resources, "bin");
const work = join(scratch, "work");
const media = mediaEnvironment(resources, scratch);
const env = {
  PATH: bin + ":/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, NODE_ENV: "production",
  OPENCHATCUT_DATA_DIR: join(work, "store"), OPENCHATCUT_DEV_PROFILE_ID: "bdce4b81-7fc2-4760-9bab-ab734ac070d1",
  CC_BROWSER_EXECUTABLE: media.A2_OCC_CHROMIUM, OPENCHATCUT_RENDER_CONCURRENCY: "2",
};

/** 启动已安装的节点运行时，按正式剪辑流程经独占锁和标准输入传参。
 * @param {Record<string, unknown>} body 工作指令
 */
function invoke(body) {
  const out = execFileSync(join(bin, "flock"), [
    "--no-fork", "--timeout", "12", "--conflict-exit-code", "75", join(work, "lock"),
    join(bin, "node"), "--import", "tsx", join(web, "scripts/a2-occ/worker.mjs"), work,
  ], { cwd: media.A2_OCC_HOME, env, input: JSON.stringify(body), encoding: "utf8", timeout: 320000 });
  assert.equal(JSON.parse(out).ok, true);
}

try {
  mkdirSync(work);
  const input = join(scratch, "fixture.mp4");
  const resultFile = join(scratch, "render.mp4");
  execFileSync(join(bin, "ffmpeg"), [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=90x160:r=30:d=1", "-c:v", "libx264", input,
  ], { env, timeout: 15000 });
  invoke({ action: "open", seed: { name: "离线验收", clips: [
    { asset: { id: "fixture", path: input, kind: "video", name: "测试" }, startFrame: 0, durationFrames: 30, muted: true },
  ] } });
  invoke({ action: "render", baseVersion: 1, preview: true, resultFile });
  const codec = execFileSync(join(bin, "ffprobe"), [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "json", resultFile,
  ], { env, timeout: 15000, encoding: "utf8" });
  assert.equal(JSON.parse(codec).streams[0].codec_name, "h264");
  const { chromium } = createRequire(join(web, "package.json"))("playwright-core");
  const browser = await chromium.launch({ executablePath: media.B1_REPORT_CHROMIUM, headless: true,
    chromiumSandbox: process.platform === "darwin", env, timeout: 20000 });
  try {
    const page = await browser.newPage();
    await page.setContent("<h1>演示报告</h1>");
    const pdf = await page.pdf();
    assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
  } finally { await browser.close(); }
  console.log("剪辑工程、H.264 导出和报告 PDF 已验证。");
} finally { rmSync(scratch, { recursive: true, force: true }); }
