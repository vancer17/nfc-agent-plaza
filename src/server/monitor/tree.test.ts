/** 真实路由与临时 SQLite 门店，验证设备树不改动分屏、机位来源或客流数据。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loginFixture } from "./session-fixture";
import { GET as snapshot, PUT as saveLayout } from "@/app/api/merchant/shops/[id]/monitor/route";
import { PUT as saveTree } from "@/app/api/merchant/shops/[id]/monitor/tree/route";
import { monitorTreeSchema, type MonitorTree } from "@/domain/monitor-tree";
import { createShop, withShopDb } from "@/server/shops/store";

const owner = "tree-owner", site = "http://shop.test", accessKey = "a".repeat(48);
const flat: MonitorTree = {
  version: 0, groups: [],
  devices: [
    { id: "first", number: 1, name: "摄像头 01", groupId: null, hidden: false },
    { id: "second", number: 2, name: "摄像头 02", groupId: null, hidden: false },
  ],
};
const edited: MonitorTree = {
  version: 0, groups: [
    { id: "floor", name: "一层", parentId: null },
    { id: "zone", name: "后场", parentId: "floor" },
  ],
  devices: [
    { id: "second", number: 2, name: "收银台", groupId: "zone", hidden: true },
    { ...flat.devices[0], groupId: "floor" },
  ],
};
let root: string, file: string, id: string, other: string, cookie: string;

function setSources(second: "on" | "off" | "missing" = "on", extra = false) {
  const sources = [
    { shopId: id, id: "door", cameraId: "first", label: "门口", group: "旧分组", main: "rtsp://cam.test/one" },
    { shopId: other, id: "other", label: "别店", main: "rtsp://cam.test/foreign" },
  ];
  const area = {
    shopId: id, id: "interior", cameraId: "second", label: "室内", group: "后场",
    enabled: second === "on", main: "rtsp://cam.test/two",
  };
  if (second !== "missing") sources.push(area);
  if (extra) sources.push({ shopId: id, id: "three", label: "新设备", main: "rtsp://cam.test/three" });
  writeFileSync(file, JSON.stringify({ accessKey, sources }), { mode: 0o600 });
}

/** 保留经营会话、经营范围和边缘清单的实际授权链。 */
async function call(body?: unknown, options: { shop?: string; origin?: string; cookie?: string; layout?: boolean } = {}) {
  const shopId = options.shop ?? id;
  const put = body !== undefined;
  const path = site + "/api/merchant/shops/" + shopId + "/monitor" + (put && !options.layout ? "/tree" : "");
  const request = new Request(path, {
    method: put ? "PUT" : "GET", body: JSON.stringify(body),
    headers: { origin: options.origin ?? site, "content-type": "application/json", cookie: options.cookie ?? cookie },
  });
  const handler = !put ? snapshot : options.layout ? saveLayout : saveTree;
  return handler(request, { params: Promise.resolve({ id: shopId }) });
}

async function tree(body?: MonitorTree): Promise<MonitorTree> {
  const result = await call(body);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  return (await result.json()).tree;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monitor-tree-"));
  vi.stubEnv("SHOP_DATA_DIR", root);
  id = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
  other = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
  mkdirSync(join(root, "monitor"), { mode: 0o700 });
  file = join(root, "monitor", "config.json");
  setSources();
  cookie = loginFixture(owner).cookie;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("首次只平铺启用机位，不从清单或布局导入分组，也不创建默认树", async () => {
  const result = await call({ version: 0, layout: 1, order: ["second", "first"] }, { layout: true });
  expect((await result.json()).tree).toEqual(flat);
  expect(await tree()).toEqual(flat);
  setSources("off");
  expect(await tree()).toEqual({ ...flat, devices: [flat.devices[0]] });
  expect(withShopDb(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='monitor_trees'").get())).toBeUndefined();
});

it("手动建组、重命名、排序和隐藏只改变树，单独校验并发版本", async () => {
  const config = readFileSync(file, "utf8");
  const before = await (await call()).json();
  withShopDb(db => {
    db.exec("CREATE TABLE monitor_analytics (shop TEXT, owner TEXT, payload TEXT, bindings TEXT)");
    db.prepare("INSERT INTO monitor_analytics VALUES(?,?,?,?)").run(id, owner, "saved-analysis", "saved-bindings");
  });
  const saved = await tree(edited);
  expect(saved).toEqual({ ...edited, version: 1 });
  expect((await call(flat)).status).toBe(409);
  const after = await (await call()).json();
  expect(after.tree).toEqual(saved);
  expect(after.config.order).toEqual(before.config.order);
  expect(after.config.cameras.map((c:{name:string})=>c.name)).toEqual(["摄像头 01","收银台"]);
  expect(after.sources.map((s:{label:string})=>s.label)).toEqual(["摄像头 01","收银台"]);
  expect(readFileSync(file, "utf8")).toBe(config);
  expect(withShopDb(db => db.prepare("SELECT * FROM monitor_analytics").all())).toEqual([
    { shop: id, owner, payload: "saved-analysis", bindings: "saved-bindings" },
  ]);
  const layout = await call({ version: 0, order: ["first", "second"], layout: 1 }, { layout: true });
  expect(await layout.json()).toMatchObject({ tree: saved, config: { layout: 1, version: 1 } });
  expect(await tree({ ...flat, version: 1 })).toEqual({ ...flat, version: 2 });
  expect((await (await call()).json()).config.layout).toBe(1);
});

it("撤下的偏好不占用现役 64 路名额，原设备恢复时保留完整命名与分组", async () => {
  await tree(edited);
  const sources = Array.from({ length: 64 }, /** 用新清单替换旧摄像头。 */ (_, index) => ({
    shopId: id, id: "nvr-" + index, label: "通道 " + index, main: "rtsp://cam.test/live/" + index,
  }));
  writeFileSync(file, JSON.stringify({ accessKey, sources }));
  const current = await tree();
  expect(current.devices).toHaveLength(64);
  const saved = await tree(current);
  expect(await tree()).toEqual(saved);
  setSources();
  expect(await tree()).toEqual({ ...edited, version: saved.version });
});

it("增减或停用机位不污染其他设备，暂时移除的机位在编辑后仍可恢复", async () => {
  const saved = await tree(edited);
  setSources("missing", true);
  const added = { id: "three", number: 3, name: "摄像头 03", groupId: null, hidden: false };
  expect(await tree()).toEqual({ ...saved, devices: [edited.devices[1], added] });
  expect((await call(saved)).status).toBe(422);
  const next = await tree({ ...saved, devices: [added, edited.devices[1]] });
  setSources("on", true);
  expect(await tree()).toEqual({ ...next, devices: [edited.devices[0], ...next.devices] });
  setSources("off", true);
  const reduced = await tree({ ...next, groups: [edited.groups[0]] });
  setSources("on", true);
  expect(await tree()).toEqual({
    ...reduced, devices: [{ ...edited.devices[0], groupId: null }, ...next.devices],
  });
});

it("拒绝跨域、未登录、非经营者以及跨店和缺少成员的请求", async () => {
  expect((await call(edited, { origin: "https://other.test" })).status).toBe(403);
  expect((await call(edited, { cookie: "" })).status).toBe(401);
  expect((await call(edited, { shop: other })).status).toBe(422);
  expect((await call({ ...flat, devices: [flat.devices[0]] })).status).toBe(422);
  expect((await call({ ...flat, devices: [flat.devices[0], { ...flat.devices[1], id: "other" }] })).status).toBe(422);
  const original = cookie;
  cookie = loginFixture("new-owner").cookie;
  expect((await call(edited)).status).toBe(404);
  cookie = original;
  expect(await tree()).toEqual(flat);
  const response = await call(edited);
  const text = await response.text();
  expect(text).not.toContain(accessKey);
  expect(text).not.toContain("cam.test");
  expect(text).not.toContain("interior");
  expect((await (await call(undefined, { shop: other })).json()).tree.version).toBe(0);
});

it("拒绝悬空引用、同级重名、循环、重复设备及写入地址、凭据、绑定等私有字段", async () => {
  const [floor, zone] = edited.groups;
  const [a, b] = flat.devices;
  for (const input of [
    { accessKey }, { url: "rtsp://cam.test" },
    { groups: [floor, floor] },
    { groups: [floor, { ...zone, parentId: null, name: " 一层 " }] },
    { groups: [floor, { ...zone, parentId: "missing" }] },
    { groups: [{ ...floor, parentId: zone.id }, zone] },
    { groups: [{ ...floor, parentId: floor.id }] },
    { groups: [{ ...floor, id: "a/b" }] },
    { groups: [{ ...floor, name: " " }] },
    { groups: Array.from({ length: 65 }, (_, i) => ({ id: String(i), name: String(i), parentId: null })) },
    { devices: [a, a] },
    ...[{ groupId: "missing" }, { sourceId: "other" }, { hidden: 1 }, { main: "rtsp://cam.test" },
      { name: "rtsp://cam.test" }, { name: "a".repeat(33) }, { name: "a\nb" }, { password: "private" },
    ].map(field => ({ devices: [a, { ...b, ...field }] })),
  ]) {
    const response = await call({ ...flat, ...input });
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("cam.test");
  }
  expect(monitorTreeSchema.safeParse({ ...edited, groups: [floor, { ...zone, name: floor.name }] }).success).toBe(true);
  expect(await tree()).toEqual(flat);
});

it("编号由服务端分配，清单重排、伪造编号、下线和恢复均不换号", async () => {
  expect(await tree()).toEqual(flat);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.sources.reverse();
  writeFileSync(file, JSON.stringify(raw));
  expect((await tree()).devices).toEqual([...flat.devices].reverse());
  const saved = await tree({ ...edited, devices: edited.devices.map(d => ({ ...d, number: 9 })) });
  expect(saved.devices).toEqual(edited.devices);
  setSources("missing",true);
  expect((await tree()).devices.map(d => d.number)).toEqual([1,3]);
  setSources("on",true);
  expect((await tree()).devices.map(d => d.number)).toEqual([2,1,3]);
});

it.each([1,2,3,4,5])("任意来源标识的 %i 台设备自动平铺，展示层不取源标签",async n=>{
  const sources=Array.from({length:n},(_,i)=>({
    shopId:id,id:"channel_"+(i*7+3),label:"原始源"+i,group:"内部组",main:"rtsp://cam.test/"+i,
  }));
  writeFileSync(file,JSON.stringify({accessKey,sources}));
  const result=await (await call()).json();
  expect(result.tree.groups).toEqual([]);
  expect(result.tree.devices.map((d:{name:string})=>d.name)).toEqual(sources.map((_,i)=>"摄像头 0"+(i+1)));
  expect(JSON.stringify(result)).not.toMatch(/原始源|内部组/);
});
