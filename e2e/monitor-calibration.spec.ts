/** 标定工作台端到端验收。进程、门店、账户、发布计划与镜头画面均限于独立合成环境。 */
import { expect, test, type APIResponse, type Browser, type Locator, type Page, type Request } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, watch } from "node:fs";
import { join } from "node:path";
import type { CalibrationFrame, CalibrationStatus, Geometry, Point } from "../src/domain/calibration";
import { prepareInstallation } from "../src/server/account/database";
import { bindMonitor } from "../src/server/monitor/access";

/** 辅助请求只访问本次临时门店的一条已签发任务。 */
interface TestTask {
  url: string;
  task: string;
  post: (data: object) => Promise<APIResponse>;
}

/** A 路审批走真实切换，B 路以既有编辑草稿检查兼容性，不签发发布权。 */
function issue(wall: Page, shop: string, origin: string, channel: "a" | "b"): TestTask {
  const grant = execFileSync(process.execPath, ["scripts/calibration-access.mjs", "issue", "--shop", shop,
    "--channel", channel, "--founder", ...(channel === "a" ? ["--publish"] : [])], { encoding: "utf8", timeout: 8000 });
  const url = grant.trim().split("\n").at(-1)!;
  const task = new URL(url).pathname.split("/").at(-1)!;
  expect(new URL(url).origin).toBe(origin);
  return {
    url, task,
    /** 模拟已登录同一账号的另一终端，不替换接口。 */
    post: (data): Promise<APIResponse> => wall.request.post("/api/monitor/calibration", {
      headers: { Origin: origin }, data: { shop, task, ...data },
    }),
  };
}

/** 按完整名称定位操作，避免相邻图层出现同名文字。 */
function button(page: Page, name: string): Locator {
  return page.getByRole("button", { name, exact: true }).first();
}

/** 用实际定格矩形换算归一化坐标，避免把留边算入画面。 */
async function pixel(page: Page, [u, v]: Point): Promise<Point> {
  const frame = await page.getByTestId("calibration-frame").boundingBox();
  if (!frame) throw new Error("未取得标定画面");
  return [frame.x + u * frame.width, frame.y + v * frame.height];
}

/** 只通过浏览器真实指针事件绘制，验证坐标落在期望的图层。 */
async function plot(page: Page, points: Point[]): Promise<void> {
  for (const p of points) await page.mouse.click(...await pixel(page, p));
}

/** 从画面中的起点按住拖至终点，触发连续预览后仅应产生一次历史操作。 */
async function drag(page: Page, from: Point, to: Point): Promise<void> {
  await page.mouse.move(...await pixel(page, from));
  await page.mouse.down();
  await page.mouse.move(...await pixel(page, to), { steps: 5 });
  await page.mouse.up();
}

/** 检查插点的真实位置和顺序，不能只依赖顶点计数。 */
async function vertexAt(page: Page, vertex: Locator, point: Point): Promise<void> {
  await expect(vertex).toBeVisible();
  const box = await vertex.boundingBox();
  if (!box) throw new Error("未命中编辑顶点");
  const [x, y] = await pixel(page, point);
  expect(Math.hypot(box.x + box.width / 2 - x, box.y + box.height / 2 - y)).toBeLessThan(3);
}

/** 仅允许记录不含密码和现场图像的合成画面。 */
async function capture(page: Page, name: string): Promise<void> {
  if (process.env.CALIBRATION_SHOTS)
    await page.screenshot({ animations: "disabled", path: join(process.env.CALIBRATION_SHOTS, name + ".png") });
}

/** 历史草稿允许带几何错误。显式定位高亮问题图层，查看时保留所有手绘区。 */
async function legacyDraft(page: Page, { url, post }: TestTask): Promise<void> {
  const frame: CalibrationFrame = (await (await post({ op: "frame" })).json()).data;
  const geometry: Geometry = {
    ...frame.geometry,
    door: {
      key: "entrance", line: [[.27,.5],[.63,.5]],
      inside: [[.29,.56],[.65,.56],[.65,.86],[.29,.86]],
      // 凹区绕过线段端点，虽未穿过实线，仍跨过右侧延长线。
      outside: [[.26,.15],[.88,.15],[.88,.77],[.71,.77],[.71,.44],[.26,.44]],
    },
    zones: [{ key: "aisle", polygon: [[.22,.2],[.8,.2],[.8,.8],[.22,.8]] }],
  };
  const names = { entrance: "原有门线", aisle: "等候区" };
  const seeded = await post({ op: "save", version: 0, geometry, names, base: frame.base, frameRef: frame.frameRef });
  expect(seeded.ok()).toBeTruthy();
  await page.goto(url);
  await expect(page.getByTestId("calibration-frame")).toBeVisible({ timeout: 12000 });
  await expect(button(page, "保存草稿")).toBeDisabled();
  const outline = page.locator('g[data-layer="outside"] polygon').first();
  await button(page, "复核").click();
  await button(page, "预检").click();
  const layer = page.locator('g[data-layer="outside"][data-active="true"]');
  const points = layer.locator('circle[aria-label*="顶点"]');
  await button(page, "定位问题").click();
  await expect(button(page, "门外确认区")).toHaveAttribute("aria-pressed", "true");
  await expect(points).toHaveCount(6);
  // 水平辅助线与竖直箭头的 SVG 包围盒在一个方向上为零。
  await expect(page.getByTestId("door-extension").first()).toBeAttached();
  await expect(layer.locator('[data-invalid="true"]')).toHaveCount(2);
  await expect(layer.locator("[data-invalid-edge]")).toHaveCount(2);
  await expect(points.nth(2)).toHaveAttribute("data-selected", "true");
  await expect(points.nth(2)).toBeInViewport();
  await expect(page.locator('[aria-label="进店方向"]')).toHaveCount(0);
  await capture(page, "legacy-error");
  await expect(outline).toBeVisible();
  await expect(button(page, "保存草稿")).toBeDisabled();
  await expect(button(page, "重新生成确认区")).toHaveCount(0);
  const status: CalibrationStatus = (await (await post({ op: "status" })).json()).data;
  expect(status.draft).toMatchObject({ version: 1, geometry, names, submitted: false });
  expect(status.canPublish).toBe(false);
}

/** 在独立触屏上下文中只带入临时登录状态。直接点闭合边插点并通过按钮删除。 */
async function mobileEditing(browser: Browser, wall: Page, url: string): Promise<void> {
  const phone = await browser.newPage({
    hasTouch: true, viewport: { width: 390, height: 844 }, storageState: await wall.context().storageState(),
  });
  try {
    await phone.goto(url);
    await expect(phone.getByTestId("calibration-frame")).toBeVisible({ timeout: 12000 });
    await button(phone, "分区").tap();
    await button(phone, "等候区").tap();
    const points = phone.locator('g[data-layer="zones"][data-active="true"] circle[aria-label*="顶点"]');
    await expect(points).toHaveCount(4);
    const position: Point = [.22,.5];
    await phone.touchscreen.tap(...await pixel(phone, position));
    await expect(points).toHaveCount(5);
    await vertexAt(phone, points.nth(4), position);
    await capture(phone, "touch-insert");
    await button(phone, "删除顶点").tap();
    await expect(points).toHaveCount(4);
    await expect(button(phone, "保存草稿")).toBeDisabled();
    await phone.touchscreen.tap(...await pixel(phone, [.8,.2]));
    await button(phone, "删除顶点").tap();
    await expect(points).toHaveCount(3);
    await vertexAt(phone, points.nth(1), [.8,.8]);
    await phone.touchscreen.tap(...await pixel(phone, [.22,.2]));
    await expect(points.first()).toHaveAttribute("data-selected", "true");
    await expect(button(phone, "删除顶点")).toBeDisabled();
    await button(phone, "撤销").tap();
    await expect(points).toHaveCount(4);
    await expect(button(phone, "保存草稿")).toBeDisabled();
  } finally {
    await phone.close();
  }
}

/** 手绘区互不联动。第一个确认区只在首点后限制落点，另一侧可直接拖矩形。 */
async function manualDoor(page: Page): Promise<void> {
  const panel = button(page, "门线");
  if (await panel.getAttribute("aria-expanded") !== "true") await panel.click();
  await button(page, "进出门线").click();
  await drag(page, [.28,.5], [.86,.5]);
  const mask = page.getByTestId("forbidden-area");
  await expect(mask).toHaveCount(0);
  await button(page, "门外确认区").click();
  await plot(page, [[.31,.24]]);
  await expect(mask).toBeVisible();
  const outside = page.locator('g[data-layer="outside"]');
  const vertices = outside.locator('circle[aria-label*="顶点"]');
  await plot(page, [[.65,.8]]);
  await expect(vertices).toHaveCount(1);
  await plot(page, [[.81,.24],[.81,.43],[.31,.43]]);
  await button(page, "完成绘制").click();
  await expect(outside.locator("polygon")).toHaveCSS("fill","none");
  await button(page, "门内确认区").click();
  await expect(mask).toBeVisible();
  const assist = page.getByRole("checkbox", {name:"绘制辅助"});
  await assist.uncheck();
  await expect(mask).toHaveCount(0);
  await assist.check();
  await capture(page, "guide");
  await button(page, "矩形").click();
  await drag(page, [.31,.55], [.81,.83]);
  await expect(page.locator('[aria-label="进店方向"]')).toBeAttached();
  const before = await outside.locator("polygon").getAttribute("points");
  await button(page, "交换门内外").click();
  await expect(outside.locator("polygon")).not.toHaveAttribute("points", before!);
  await button(page, "撤销").click();
  await expect(outside.locator("polygon")).toHaveAttribute("points", before!);
  await button(page, "进出门线").click();
  await drag(page, [.58,.5],[.58,.48]);
  await expect(outside.locator("polygon")).toHaveAttribute("points", before!);
  await button(page, "撤销").click();
  await capture(page,"door");
}

/** 统计区域增删顶点，验证文本编辑不误删图形。 */
async function editZone(page: Page): Promise<void> {
  await button(page, "分区").click();
  await button(page, "添加统计区").click();
  await plot(page, [[.63,.64],[.9,.64],[.9,.87],[.63,.87]]);
  await button(page, "完成绘制").click();
  const points = page.locator('g[data-layer="zones"][data-active="true"] circle[aria-label*="顶点"]');
  await expect(points).toHaveCount(4);
  await plot(page, [[.63,.64]]);
  const name = page.getByRole("textbox", { name: /显示名称/ });
  await name.fill("等候区一");
  await name.press("Backspace");
  await expect(name).toHaveValue("等候区");
  await expect(points).toHaveCount(4);
  await drag(page, [.73,.64], [.73,.58]);
  await expect(points).toHaveCount(5);
  await vertexAt(page, points.nth(1), [.73,.58]);
  await vertexAt(page, points.nth(2), [.9,.64]);
  await capture(page, "edge-drag");
  await button(page, "撤销").click();
  await expect(points).toHaveCount(4);
  await button(page, "重做").click();
  await expect(points).toHaveCount(5);
  await plot(page, [[.73,.58]]);
  await page.keyboard.press("Delete");
  await expect(points).toHaveCount(4);
  await plot(page, [[.48,.43]]);
  await page.keyboard.press("Backspace");
  await expect(points).toHaveCount(4);
  await capture(page, "zone");
}

/** 不同传输分别验证真实浏览器时钟和服务端映射。空场须收到观测，不能用等待状态代替。 */
async function playback(page: Page, shop: string): Promise<void> {
  for (const mode of ["rtc", "mse"]) {
    if (mode === "mse") {
      await page.addInitScript(/** 模拟只支持兼容流的浏览器。 */ (): void => {
        Object.defineProperty(window,"RTCPeerConnection",{ value: undefined });
      });
    }
    await page.goto("/merchant/monitor?shop=" + shop);
    // 两路首帧先后顺序不固定，等两路都就绪再按机位核对选窗前后的连接。
    const sources = page.locator('video[data-protocol="' + mode + '"][data-first-frame-ms]');
    await expect(sources).toHaveCount(2, { timeout: 15000 });
    const channels = ["测试-01", "测试-02"].map(/** 以机位标签定位同一窗口。 */ (name): Locator =>
      sources.and(page.getByLabel(name + " 实时预览", { exact: true })));
    const streams = await Promise.all(channels.map(/** 记录两路连接标识。 */ async (source): Promise<string> => {
      await expect(source).toBeVisible();
      const stream = await source.getAttribute("data-stream-id");
      if (!stream) throw new Error("预览缺少播放连接标识");
      return stream;
    }));
    await expect(page.getByRole("button", {name: /实时跟踪|分析预览|脚点/})).toHaveCount(0);
    await expect(page.getByTestId("tracking-synced")).toHaveCount(2, { timeout: 15000 });
    await expect(page.getByText(/采样无人|本帧无人/)).toHaveCount(0);
    await expect(page.getByTestId("tracking-boxes")).toHaveCount(0);
    await button(page, "选择窗口 测试-02").click();
    for (const [index, source] of channels.entries()) {
      await expect(source).toHaveAttribute("data-stream-id", streams[index]);
    }
    await expect(page.getByTestId("tracking-synced")).toHaveCount(2, { timeout: 10000 });
    await capture(page, mode);
  }
  await page.addInitScript(/** 无视频解码能力时自动回退同帧抽样。 */ (): void => {
    Object.defineProperty(window, "MediaSource", { value: undefined });
  });
}

test("双路合成标定、草稿冲突、全计划预检、受控发布与工程撤权",
  /** 使用本机构建和真实隔离监控桥，不替换任何标定接口。 */
  async ({ page: wall, baseURL, browser }): Promise<void> => {
    const root = process.env.CALIBRATION_LAB!, app = process.env.TRAFFIC_APP!;
    const origin = baseURL!, accounts = join(root, "accounts"), shops = join(root, "shops");
    const edge = join(process.cwd(), "scripts/camera-edge");
    if (!root || !app || existsSync(join(root, "config"))) throw new Error("请设置验收环境并使用尚不存在的临时目录");
    const lab = spawn(join(app, "venv/bin/python"), ["-B", "-m", "tests.calibration_lab", root, app, origin], {
      cwd: edge, stdio: ["ignore", "ignore", "inherit"],
    });
    try {
      // 先订阅目录再读初态，标定控制器就绪后才发起浏览器请求。
      const changes = watch(root);
      try {
        const signal = AbortSignal.timeout(20000);
        while (!existsSync(join(root, "calibration.sock"))) {
          await once(changes, "change", { signal });
        }
      } finally {
        changes.close();
      }
      Object.assign(process.env, { MERCHANT_ACCESS_DIR: accounts, MERCHANT_ORIGIN: origin, SHOP_DATA_DIR: shops });
      const password = randomBytes(18).toString("hex");
      const headers = { Origin: origin };
      const setup = await wall.request.post("/api/account/setup", {
        headers, data: { username: "试点管理员", password, code: prepareInstallation() },
      });
      expect(setup.ok()).toBe(true);
      const registered = await wall.request.post("/api/merchant/shops", { headers, data: {name: "演示餐厅", category: "restaurant"} });
      expect(registered.status()).toBe(201);
      const shop: string = (await registered.json()).shop.merchant.id;
      bindMonitor({ origin, database: join(accounts, "monitor.sqlite"), secure: false }, {
        shop, edgeShop: "sample", gateway: "local", socket: join(root, "monitor.sock"),
        channels: ["a","b"], heat: true, manage: false,
      });
      const legacy = issue(wall, shop, origin, "b");
      await legacyDraft(wall, legacy);
      await mobileEditing(browser, wall, legacy.url);
      execFileSync(process.execPath, ["scripts/calibration-access.mjs", "revoke", legacy.task]);
      const { task, post } = issue(wall, shop, origin, "a");
      if (process.env.CALIBRATION_VIDEO === "1") await playback(wall, shop);
      await wall.goto("/merchant/monitor?shop=" + shop);
      await wall.getByRole("button", {name:"更多操作"}).click();
      const link = wall.getByRole("button", {name:"打开标定任务"});
      await expect(link).toBeVisible({timeout:10000});
      const count = wall.context().pages().length;
      await link.click();
      const page = wall;
      expect(page.context().pages()).toHaveLength(count);
      await expect(wall).toHaveURL(/\/merchant\/monitor/);
      const frame = page.getByTestId("calibration-frame");
      await expect(frame).toBeVisible({timeout:12000});
      await button(page, "位置核准").click();
      await button(page, "位置核准区 1").click();
      await button(page, "删除位置核准区").click();
      await button(page, "添加位置核准区").click();
      await button(page, "矩形").click();
      await drag(page, [.05, .02], [.98, .98]);
      await expect(page.locator('g[data-layer="position_regions"] polygon').first()).toBeVisible();
      await capture(page, "position");
      await manualDoor(page);
      await editZone(page);
      await button(page, "保存草稿").click();
      await expect(page.getByText(/草稿 v1/)).toBeVisible();
      const current: CalibrationStatus = (await (await post({op:"status"})).json()).data;
      if (!current.draft?.geometry.door) throw new Error("草稿未保存完整门线");
      const { base, geometry, names } = current.draft;
      const door = current.draft.geometry.door;
      expect(door.line).toHaveLength(2);
      expect(door.inside).toHaveLength(4);
      expect(door.outside).toHaveLength(4);
      for (const point of door.inside) expect(point[1]).toBeGreaterThan(door.line[0][1]);
      for (const point of door.outside) expect(point[1]).toBeLessThan(door.line[0][1]);
      expect(geometry.zones[0].polygon).toHaveLength(4);
      expect(geometry.position_regions).toHaveLength(1);
      expect(geometry.position_regions[0]).toHaveLength(4);
      const frozen: CalibrationFrame = (await (await post({op:"frame"})).json()).data;
      expect(geometry.exclude).toEqual(frozen.geometry.exclude);
      expect((await post({op:"save",version:0,geometry,names,base,frameRef:frozen.frameRef})).status()).toBe(409);
      const overlay = await post({ op:"overlay", version:1 });
      expect(overlay.status()).toBe(200);
      const data = (await overlay.json()).data;
      expect(data).toMatchObject({ version: frozen.version, submitted: false, zones: [{ name:"等候区" }] });
      expect(data).not.toHaveProperty("exclude");
      expect((await post({ op:"overlay", version:2 })).status()).toBe(409);
      await button(page, "预览草稿").click();
      const draft = page.locator('svg[aria-label="草稿标线"]');
      await expect(draft).toBeVisible({timeout:10000});
      await expect(draft).toHaveAttribute("stroke-dasharray","7 5");
      await expect(draft).toHaveAttribute("fill","none");
      await capture(page, "wall");
      await expect(page.getByRole("status", { name: "低帧率预览" })).toHaveCount(2, { timeout: 10000 });
      await expect(page.getByTestId("tracking-synced")).toHaveCount(2, { timeout: 10000 });
      await expect(page.getByText(/采样无人|本帧无人/)).toHaveCount(0);
      await expect(draft).toBeVisible();
      await capture(page,"sample");
      await button(page, "标线").click();
      await expect(draft).toHaveCount(0);
      await button(page,"更多操作").click();
      await link.click();
      await expect(frame).toBeVisible();
      if (await button(page,"复核").getAttribute("aria-expanded") !== "true") await button(page,"复核").click();
      await expect(button(page, "保存草稿")).toBeDisabled();
      await button(page, "预检").click();
      await expect(page.getByText("预检通过", {exact:true})).toBeVisible();
      await capture(page, "review");
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 680 });
        await page.evaluate(/** 核对底部影响说明不会被固定按钮遮挡。 */ (): void =>
          window.scrollTo(0, document.documentElement.scrollHeight));
        expect(await page.evaluate(/** 页面宽度不超出设备。 */ (): number =>
          document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
        const impact = await page.getByText(/切换期间整份计划/).first().boundingBox();
        const footer = await page.locator("footer").first().boundingBox();
        expect(impact && footer && impact.y + impact.height <= footer.y).toBeTruthy();
        await capture(page, width === 390 ? "mobile" : "narrow");
      }
      await page.setViewportSize({width:1440,height:900});
      await button(page, "提交复核").click();
      await expect(button(page, "预览草稿")).toBeEnabled();
      expect((await (await post({op:"overlay",version:1})).json()).data.submitted).toBe(true);
      await button(page, "核准发布").click();
      const dialog = page.getByRole("dialog",{name:"核准发布"});
      await expect(dialog.getByRole("button",{name:"确认发布"})).toBeDisabled();
      if (process.env.CALIBRATION_SWITCH === "1") {
        await dialog.getByRole("checkbox").check();
        await dialog.getByLabel("当前管理员密码").fill(password);
        const calls: string[] = [];
        /** 只记录浏览器发出的标定操作名，抛弃密码、会话、任务编号等内容。 */
        function collect(request: Request): void {
          if (new URL(request.url()).pathname !== "/api/monitor/calibration") return;
          const command = request.postDataJSON();
          calls.push(command.op === "watch" ? ("key" in command.source ? "progress" : "freeze") : command.op);
        }
        page.on("request", collect);
        await dialog.getByRole("button",{name:"确认发布"}).click();
        await expect(page.getByText("等待切换", {exact:true})).toBeVisible();
        await capture(page,"queued");
        await expect(page.getByText("已生效",{exact:true})).toBeVisible({timeout:410000});
        await expect(frame).toBeVisible({ timeout: 12000 });
        page.off("request", collect);
        expect(calls.filter(/** 区分编辑页面与临时单次操作。 */ op => ["check", "status", "progress"].includes(op)))
          .toEqual(["status", "progress", "status"]);
        const after = (await (await post({op:"frame"})).json()).data;
        expect(after.revision).toBe(frozen.revision + 1);
        expect(after.geometry).toEqual(geometry);
        expect(after.rollback).toEqual(frozen.geometry);
        expect((await post({op:"check",frameRef:frozen.frameRef})).status()).toBe(409);
        await capture(page,"active");
        const active = await page.request.get("/api/monitor/overlay?" +
          new URLSearchParams({ shop, channel: "a", version: after.version }));
        expect(await active.json()).toMatchObject({ version: after.version, zones: geometry.zones,
          door: { line: door.line, inside: door.inside, outside: door.outside } });
        expect((await post({ op: "overlay", version: 1 })).status()).toBe(409);
        await button(page, "返回监控").click();
        const published = page.locator('svg[aria-label="已生效标线"]').filter({
          has: page.locator("polyline"),
        });
        await expect(published).toBeVisible({ timeout: 12000 });
        await expect(published).not.toHaveAttribute("stroke-dasharray", "7 5");
        await expect(draft).toHaveCount(0);
        await capture(page, "published");
        await button(page,"更多操作").click();
        await link.click();
        await expect(frame).toBeVisible();
        execFileSync(join(app, "venv/bin/python"), ["-B","-c",
          "from pathlib import Path; from traffic import SharingStore; import sys,sqlite3; d=Path(sys.argv[1]); " +
          "db=d/'accounts/monitor.sqlite'; owner=sqlite3.connect(db).execute('SELECT owner FROM account_organizations').fetchone()[0]; " +
          "s=SharingStore(d/'config/plan.json',d/'traffic.sqlite',db,d/'shops/shops.sqlite',sys.argv[2]); assert len(s.sources(owner))==1",
          root, origin], {cwd:edge});
      } else await dialog.getByRole("button",{name:"取消"}).click();
      execFileSync(process.execPath, ["scripts/calibration-access.mjs","revoke",task]);
      await expect(frame).toHaveCount(0,{timeout:12000});
      expect((await post({op:"frame"})).status()).toBe(403);
    } finally {
      // 先结束浏览器的长订阅，合成控制器才能完成连接清理并退出。
      await wall.close();
      if (lab.exitCode === null && lab.signalCode === null) {
        const ended = once(lab,"exit");
        lab.kill("SIGTERM");
        await ended;
      }
    }
  },
);
