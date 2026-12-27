/** 从旧版门店布局迁移机位身份。只读 SQLite，默认预检，显式传入 --apply 后原子更新边缘清单。 */
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { configSchema } from "../../src/server/monitor/config.ts";

/**
 * 只采纳现经营者保存的旧机位。已转为纯布局的记录无需处理。
 * @param {string} root 工作台本机数据目录。
 */
function legacyCameras(root) {
  const db = new DatabaseSync(join(root, "shops.sqlite"), { readOnly: true });
  const cameras = new Map();
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_configs'").get()) return cameras;
    const query = db.prepare(`SELECT m.shop, m.payload FROM monitor_configs m
      JOIN shops s ON m.shop=s.id AND m.owner=s.owner`);
    for (const { shop, payload } of query.iterate()) {
      if (typeof shop !== "string" || typeof payload !== "string") throw new Error("门店记录异常");
      for (const camera of JSON.parse(payload).cameras ?? []) {
        const key = shop + "/" + camera.sourceId;
        if (cameras.has(key) || !camera.id || !camera.name || typeof camera.enabled !== "boolean") {
          throw new Error("旧机位配置异常");
        }
        cameras.set(key, camera);
      }
    }
    return cameras;
  } finally {
    db.close();
  }
}

/** 每个来源只迁移一次，绝不修改设备密钥、媒体地址、规则、版本和历史桶。 */
async function migrate() {
  const { values } = parseArgs({ options: { apply: { type: "boolean" } } });
  const root = resolve(process.env.SHOP_DATA_DIR || ".shop-data");
  const path = join(root, "monitor/config.json");
  const info = await lstat(path);
  if (!info.isFile() || info.size > 1024 * 1024 ||
      (process.platform !== "win32" && (info.mode & 0o077))) throw new Error("清单权限或大小异常");
  const original = await readFile(path, "utf8");
  const raw = JSON.parse(original);
  configSchema.parse(raw);
  const legacy = legacyCameras(root);
  let count = 0;
  for (const source of raw.sources) {
    const old = legacy.get(source.shopId + "/" + source.id);
    if (!old || source.cameraId !== undefined) continue;
    Object.assign(source, { cameraId: old.id, label: old.name, enabled: old.enabled, group: old.group });
    count++;
  }
  configSchema.parse(raw);
  const output = JSON.stringify(raw, null, 2);
  if (Buffer.byteLength(output) > 1024 * 1024) throw new Error("清单过大");
  console.info("清单共 %d 路，待迁移 %d 路。", raw.sources.length, count);
  if (!values.apply || !count) return;

  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, output, { flag: "wx", mode: 0o600 });
    if (await readFile(path, "utf8") !== original) throw new Error("清单已变化");
    await rename(temp, path);
    console.info("机位身份已保存，两个数据库均未写入。");
  } finally {
    await rm(temp, { force: true });
  }
}

migrate().catch(() => {
  console.error("迁移失败，原清单保留。请检查数据目录、旧机位编号及文件权限。");
  process.exitCode = 1;
});
