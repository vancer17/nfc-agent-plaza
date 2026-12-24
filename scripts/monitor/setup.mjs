/** 在边缘主机上交互式登记视频源。敏感地址只从隐藏输入读取，不进入进程参数或工作台。 */
import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { configSchema, readPrivateConfig } from "../../src/server/monitor/config.ts";

/** 对门店、机位和可选子码流做校验，通过受限的临时文件原子替换私有配置。 */
async function setup() {
  const [shopId, id, label] = process.argv.slice(2);
  if (shopId === "--key") {
    if (!process.stdout.isTTY || !process.stdin.isTTY) throw new Error("需要交互终端");
    console.info("本机监控访问码，请勿转发或录屏。\n%s", (await readPrivateConfig()).accessKey);
    return;
  }
  if (!shopId || !/^[a-zA-Z0-9_-]{1,90}$/.test(shopId) || !id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)
      || !label?.trim() || label.length > 32 || /rtsps?:\/\//i.test(label)) {
    console.info("用法  npm run monitor:setup -- 门店ID 机位ID 显示名称");
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("需要交互终端");
  const dir = resolve(process.env.SHOP_DATA_DIR || ".shop-data", "monitor");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "config.json");
  const config = await readPrivateConfig().catch(error => {
    if (error.code !== "ENOENT") throw error;
    return configSchema.parse({ accessKey: randomBytes(24).toString("hex"), sources: [] });
  });
  const old = config.sources.find(s => s.shopId === shopId && s.id === id);
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  try {
    if (old) {
      console.info("该机位已登记，输入 YES 确认替换，其他输入取消。");
      if (await rl.question("") !== "YES") return;
    }
    console.info("粘贴完整主码流 RTSP 地址并回车，输入不回显。");
    const main = (await rl.question("")).trim();
    console.info("粘贴子码流 RTSP 地址，直接回车跳过。");
    const sub = (await rl.question("")).trim() || undefined;
    const next = { shopId, id, label: label.trim(), main, sub };
    if (old) Object.assign(old, next);
    const sources = old ? config.sources : [...config.sources, next];
    const output = JSON.stringify(configSchema.parse({ ...config, sources }), null, 2);
    if (Buffer.byteLength(output) > 1024 * 1024) throw new Error("配置过大");
    const temp = join(dir, randomBytes(12).toString("hex"));
    await writeFile(temp, output, { flag: "wx", mode: 0o600 });
    await rename(temp, file);
    console.info("已保存，运行中的网关将自动更新。未启动时执行 npm run monitor:gateway。在私有终端运行 npm run monitor:key 查看访问码。");
  } finally {
    rl.close();
  }
}
setup().catch(() => {
  console.error("监控配置操作失败，请检查本机终端、地址、文件权限及配置格式。");
  process.exitCode = 1;
});
