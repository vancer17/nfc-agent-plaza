/** 边缘清单迁移命令集成测试。子进程只读取临时 SQLite 和模拟清单，不访问现场目录或网络。 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = resolve("scripts/monitor/migrate.mjs");
const accessKey = "abcdef".repeat(8);
const door = { shopId: "first", id: "door", label: "源一", main: "rtsp://reader:private-test@camera.test/main",
  sub: "rtsps://camera.test/low?token=private-test" };
const area = { shopId: "first", id: "area", label: "源二", main: "rtsp://camera.test/area" };
const other = { shopId: "second", id: "door", label: "其他门店", main: "rtsp://camera.test/other" };
const legacy = [
  { id: "old-door", sourceId: "door", name: "大门", enabled: true, group: "入口" },
  { id: "old-area", sourceId: "area", name: "大堂", enabled: false, group: "室内" },
];
let root: string;
let config: string;
let shops: string;
let traffic: string;

beforeEach(/** 同名来源分属不同门店，旧经营者的绑定不能被现经营者继承。 */ () => {
  root = mkdtempSync(join(tmpdir(), "monitor-migration-"));
  mkdirSync(join(root, "monitor"), { mode: 0o700 });
  shops = join(root, "shops.sqlite");
  traffic = join(root, "monitor", "traffic.sqlite");
  config = join(root, "monitor", "config.json");
  writeFileSync(config, JSON.stringify({ accessKey, sources: [door, area, other] }), { mode: 0o600 });
  const db = new DatabaseSync(shops);
  try {
    db.exec(`CREATE TABLE shops (id TEXT PRIMARY KEY, owner TEXT);
      INSERT INTO shops VALUES ('first','alice'),('second','bob');
      CREATE TABLE monitor_configs (shop TEXT, owner TEXT, payload TEXT, PRIMARY KEY (shop,owner));
      CREATE TABLE monitor_analytics (shop TEXT, owner TEXT, payload TEXT, bindings TEXT);
      INSERT INTO monitor_analytics VALUES ('first','alice','{"version":5,"cameras":[{"cameraId":"old-door","revision":5}]}','{"old-door":"binding"}');`);
    const insert = db.prepare("INSERT INTO monitor_configs VALUES (?,?,?)");
    const layout = { version: 9, layout: 2, order: ["old-area", "old-door"] };
    insert.run("first", "alice", JSON.stringify({ ...layout, cameras: legacy }));
    insert.run("first", "previous", JSON.stringify({ ...layout, cameras: legacy }));
    insert.run("second", "bob", JSON.stringify({ ...layout, order: ["door"] }));
  } finally {
    db.close();
  }
  const history = new DatabaseSync(traffic);
  try {
    history.exec(`CREATE TABLE traffic_buckets (shop TEXT, camera TEXT, source TEXT, revision INTEGER, total INTEGER);
      INSERT INTO traffic_buckets VALUES ('first','old-door','door',5,127);`);
  } finally {
    history.close();
  }
});

afterEach(/** 删除本例独立的临时文件。 */ () => {
  rmSync(root, { force: true, recursive: true });
});

/** 使用真实 Node 入口，逐字节核对两份数据库，确保命令输出及失败路径都不暴露私有材料。 */
function migrate(expectedStatus: number, ...args: string[]): string {
  const before = [readFileSync(shops), readFileSync(traffic)];
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, env: { ...process.env, SHOP_DATA_DIR: root }, encoding: "utf8", timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  const output = result.stdout + result.stderr;
  for (const secret of [root, accessKey, "private-test", "camera.test", "rtsp://", "rtsps://"]) {
    expect(output).not.toContain(secret);
  }
  expect(result.status).toBe(expectedStatus);
  expect(readFileSync(shops).equals(before[0])).toBe(true);
  expect(readFileSync(traffic).equals(before[1])).toBe(true);
  expect(readdirSync(join(root, "monitor")).sort()).toEqual(["config.json", "traffic.sqlite"]);
  return result.stdout;
}

it("预检不落盘，应用后保留原机位编号、名称、停用状态和私有地址，再次执行不改文件", /** 完整执行两次升级。 */ () => {
  const original = readFileSync(config, "utf8");
  expect(migrate(0)).toContain("待迁移 2 路");
  expect(readFileSync(config, "utf8")).toBe(original);
  expect(migrate(0, "--apply")).toContain("待迁移 2 路");
  const saved = readFileSync(config, "utf8");
  expect(JSON.parse(saved)).toEqual({
    accessKey,
    sources: [
      { ...door, cameraId: "old-door", label: "大门", enabled: true, group: "入口" },
      { ...area, cameraId: "old-area", label: "大堂", enabled: false, group: "室内" },
      other,
    ],
  });
  if (process.platform !== "win32") expect(statSync(config).mode & 0o777).toBe(0o600);
  const inode = statSync(config).ino;
  expect(migrate(0, "--apply")).toContain("待迁移 0 路");
  expect(readFileSync(config, "utf8")).toBe(saved);
  expect(statSync(config).ino).toBe(inode);
});

it("部分机位已显式登记时只迁移尚未登记的来源", /** 不覆盖新清单中的手工更名和启用状态。 */ () => {
  const previous = { ...door, cameraId: "old-door", label: "大门新名称", enabled: false, group: "新分组" };
  writeFileSync(config, JSON.stringify({ accessKey, sources: [previous, area] }));
  expect(migrate(0, "--apply")).toContain("待迁移 1 路");
  expect(JSON.parse(readFileSync(config, "utf8")).sources[0]).toEqual(previous);
});

it("同店另一来源已占用旧机位编号时预检和应用均失败，不写入部分机位", /** 检查迁移后的身份冲突。 */ () => {
  const original = JSON.stringify({ accessKey, sources: [door, area, { ...area, id: "old-door" }] });
  writeFileSync(config, original);
  migrate(1);
  migrate(1, "--apply");
  expect(readFileSync(config, "utf8")).toBe(original);
});

it.skipIf(process.platform === "win32")("清单对其他用户可读时拒绝执行且保留原件", /** 验证 POSIX 文件权限。 */ () => {
  const original = readFileSync(config, "utf8");
  chmodSync(config, 0o644);
  migrate(1, "--apply");
  expect(readFileSync(config, "utf8")).toBe(original);
});
