/** 双端真实页面、独立 A2 数据库和本机互联服务。仅在隔离网络协调进程内运行。 */
import { expect, test, type Page, type Route } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { prepareInstallation } from "../src/server/account/database";
import { createShop, withShopDb } from "../src/server/shops/store";

/** 在来源端的隔离工作台库登记完整门店，与 P1 合成绑定使用同一标识；不修改 P1 原始夹具。 */
function seedSource(dir: string): void {
  process.env.SHOP_DATA_DIR = join(dir, "shops");
  // 故意同名，只有餐饮店有绑定，不能凭名称将酒店指向餐饮店的入口。
  createShop("demo-merchant", { name: "示例门店", category: "hotel" });
  const shop = createShop("demo-merchant", { name: "示例门店", category: "restaurant" });
  const before = shop.merchant.id;
  shop.merchant.id = "shop_a";
  for (const card of shop.cards) card.merchantId = shop.merchant.id;
  withShopDb(/** 点位归属和测试编号须一起提交，提交时重新检查外键。 */ (db): void => {
    db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON");
    try {
      db.prepare("UPDATE shops SET id=?,config=? WHERE id=?").run(shop.merchant.id, JSON.stringify(shop), before);
      db.prepare("UPDATE shop_points SET shop_id=? WHERE shop_id=?").run(shop.merchant.id, before);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** 关闭或尚未启用时不展示互联页签，工作台也不能越过授权直接查询。 */
async function disabled(page: Page, base: string): Promise<void> {
  await expect(page.getByRole("tab", { name: "互联门店" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "门店互联", exact: true })).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "启用门店互联" })).toBeEnabled();
  const blocked = await page.request.post(base + "/api/federation", { headers: { Origin: base }, data: { op: "list" } });
  expect(blocked.status()).toBe(404);
}

/** 初始化两端管理员。A 从已有门店发起共享，B 从空库连接已有门店。 */
async function activate(page: Page, base: string, dir: string, node: "A" | "B"): Promise<string> {
  const password = randomBytes(18).toString("hex");
  const path = join(dir, "accounts");
  mkdirSync(path, { mode: 0o700, recursive: true });
  process.env.MERCHANT_ORIGIN = base;
  process.env.MERCHANT_ACCESS_DIR = path;
  const setup = await page.request.post(base + "/api/account/setup", {
    headers: { Origin: base }, data: { username: "试点管理员", password, code: prepareInstallation() },
  });
  expect(setup.ok()).toBe(true);
  if (node === "A") seedSource(dir);
  // 关闭时独立业务页和设置页都只能看到管理开关。
  await page.goto(base + (node === "A" ? "/merchant/federation" : "/merchant/system?tab=services&code=discard"));
  await expect(page).toHaveURL(base + "/merchant/system?tab=services");
  await expect(page.getByRole("heading", { name: "服务管理", level: 1 })).toBeVisible();
  await disabled(page, base);
  if (node === "A" && process.env.FEDERATION_SHOTS)
    await page.screenshot({ path: join(process.env.FEDERATION_SHOTS, "disabled.png") });
  const dialog = page.getByRole("dialog");
  const toggle = page.getByRole("switch", { name: "启用门店互联" });
  await toggle.click();
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await disabled(page, base);
  await toggle.click();
  const centered = await dialog.evaluate(/** 弹窗中心不受工作台侧栏影响。 */ (element): boolean => {
    const box = element.getBoundingClientRect();
    return Math.abs(box.x + box.width / 2 - innerWidth / 2) < 2 && Math.abs(box.y + box.height / 2 - innerHeight / 2) < 2;
  });
  expect(centered).toBe(true);
  if (process.env.FEDERATION_SHOTS) await page.screenshot({ path: join(process.env.FEDERATION_SHOTS, node + "-notice.png") });
  const accept = dialog.getByRole("button", { name: "同意并启用" });
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await expect(accept).toBeDisabled();
  if (node === "B") {
    await page.setViewportSize({ width: 320, height: 480 });
    await expect(accept).toBeInViewport();
    await dialog.getByRole("checkbox").scrollIntoViewIfNeeded();
    await expect(dialog.getByRole("checkbox")).toBeInViewport();
    const overflow = await dialog.evaluate(/** 小屏内滚动不能挤出整个页面。 */ (element): boolean =>
      element.scrollWidth > element.clientWidth || document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(/** 首次进入接收页时模拟无相机接口的手机。 */ (): void => {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    });
  }
  await dialog.getByLabel("当前管理员密码").fill(password);
  await expect(accept).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await accept.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("switch", { name: "关闭门店互联" })).toBeChecked();
  if (node === "A") {
    await expect(page.getByRole("link", { name: "门店互联", exact: true })).toBeVisible();
    if (process.env.FEDERATION_SHOTS) await page.screenshot({
      animations: "disabled", path: join(process.env.FEDERATION_SHOTS, "settings.png"),
    });
    await page.getByRole("link", { name: "门店管理", exact: true }).click();
    await page.getByRole("row", { name: /示例门店.*酒店/ }).getByRole("button", { name: /共享客流/ }).click();
    await expect(page.getByRole("dialog", { name: "暂无可共享入口" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "门店互联", exact: true }).click();
    await page.getByRole("button", { name: "发出邀请" }).click();
  } else {
    await page.goto(base + "/merchant/federation?invite=discard");
    await expect(page).toHaveURL(base + "/merchant/federation");
    await page.getByRole("button", { name: "接收邀请" }).click();
  }
  await expect(dialog.getByRole("button", { name: node === "A" ? "生成邀请" : "提交配对申请" })).toBeVisible();
  if (node === "B") {
    await expect(dialog.getByText(/当前可粘贴邀请或导入原图/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "相机扫码" })).toHaveCount(0);
    await expect(dialog.getByLabel("导入 PNG 原图")).toBeEnabled();
    await expect(dialog.getByLabel("邀请链接")).toBeEditable();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.evaluate(/** 恢复浏览器接口，再用合成视频帧验证正常扫码。 */ (): void => {
      Reflect.deleteProperty(navigator, "mediaDevices");
    });
    await page.getByRole("button", { name: "接收邀请" }).click();
    await expect(dialog.getByRole("button", { name: "相机扫码" })).toBeVisible();
  }
  return password;
}

/** 只延迟真实写入回执，让每秒一次的目录轮询有机会先看到申请，不替换后端结果。 */
async function submitWithDelay(page: Page, operation: "invite" | "join"): Promise<void> {
  const endpoint = "**/api/federation";
  const dialog = page.getByRole("dialog");
  const title = operation === "invite" ? "发出共享邀请" : "接收邀请";
  let activeAtReceipt = false;
  /** 仅拦截当前配对操作一次，不改变后续授权、摘要查询和清屏测速。 */
  async function intercept(route: Route): Promise<void> {
    const body: unknown = route.request().postDataJSON();
    if (!body || typeof body !== "object" || !("op" in body) || body.op !== operation) {
      await route.continue();
      return;
    }
    const response = await route.fetch({ maxRedirects: 0, timeout: 15000 });
    try {
      await delay(1700);
      activeAtReceipt = response.ok() && await page.getByRole("dialog", { name: title, exact: true }).isVisible();
      await route.fulfill({ response });
    } finally { await response.dispose(); }
  }
  await page.route(endpoint, intercept);
  try {
    await dialog.getByRole("button", { name: operation === "invite" ? "生成邀请" : "提交配对申请" }).click();
    await expect(dialog).toBeHidden({ timeout: 15000 });
    expect(activeAtReceipt, "回执到达前应保留当前配对表单").toBe(true);
  } finally { await page.unroute(endpoint, intercept); }
}

/** 双方管理员通过独立步骤分别核对和批准，批准前不允许展开摘要。 */
async function approve(page: Page, password: string): Promise<void> {
  await page.getByRole("button", { name: "核对并批准" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("当前管理员密码").fill(password);
  await dialog.getByRole("button", { name: "批准配对" }).click();
  await expect(dialog).toBeHidden();
}

/** 等到第一个完整的授权窗，再通过原 P1 写入器结算合成观测并测量可见页面。 */
async function readWindow(page: Page): Promise<void> {
  const root = process.env.FEDERATION_TEST_ROOT!;
  const start = Math.floor(Date.now() / 300000) * 300;
  const end = start + 600;
  console.log("等待完整授权窗至", new Date(end * 1000).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai" }));
  await delay(end * 1000 + 350 - Date.now());
  execFileSync(process.env.TRAFFIC_PYTHON!, [
    "-B", "-c",
    "from pathlib import Path; from tests.sharing_fixture import seconds; import sys; seconds(Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), entries=3)",
    join(root, "traffic"), String(start), String(end),
  ], { cwd: process.env.FEDERATION_TRAFFIC_BASE });
  const coverage = page.getByText("有效观测 300 / 300 秒");
  await expect(coverage).toBeVisible({ timeout: 15000 });
  const value = page.locator("article strong").filter({ hasText: /^3$/ });
  if (process.env.FEDERATION_SHOTS) await page.screenshot({ path: join(process.env.FEDERATION_SHOTS, "summary.png") });
  const times: number[] = [];
  for (let i = 0; i < 30; i++) {
    await page.getByRole("button", { name: "我共享的", exact: true }).click();
    await expect(coverage).toHaveCount(0);
    const before = performance.now();
    await page.getByRole("button", { name: "我接收的", exact: true }).click();
    await coverage.waitFor({ state: "visible", timeout: 5000 });
    await expect(value).toBeVisible();
    times.push(performance.now() - before);
    await delay(200);
  }
  times.sort(/** 取最近秩。 */ (a, b) => a - b);
  console.log("30 次点击至完整摘要 P50/P95/max ms", [times[14], times[28], times[29]].map(Math.round));
  expect(times[28]).toBeLessThan(5000);
}

test("真实双节点扫码配对、只读摘要、暂停恢复与服务关闭", /** 两套互相隔离的浏览器上下文。 */
  async ({ browser, page: source }, info): Promise<void> => {
    const full = process.env.SERVICE_WINDOW === "1";
    if (full) test.setTimeout(675000);
    const receiver = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      const dir = info.project.outputDir;
      const a = await activate(source, "http://127.0.0.1:3227", join(dir, "A"), "A");
      const b = await activate(receiver, "http://127.0.0.1:3228", join(dir, "B"), "B");
      const dialog = source.getByRole("dialog");
      await dialog.getByLabel("当前管理员密码").fill(a);
      await submitWithDelay(source, "invite");
      const image = source.getByRole("img", { name: "一次性邀请二维码" });
      await expect(image).toBeVisible({ timeout: 15000 });
      const data = await image.getAttribute("src");
      if (!data?.startsWith("data:image/png;base64,")) throw new Error("无有效单码原图");
      // 将原始邀请投影到本机画布，走浏览器的真实视频解码流程，避免访问任何物理摄像头。
      await receiver.evaluate(/** 用合成媒体源驱动相机组件，仅替代采集硬件。 */ async (src): Promise<void> => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        navigator.mediaDevices.getUserMedia = /** 返回原图投影成的视频帧。 */ async (): Promise<MediaStream> => {
          const stream = canvas.captureStream(5);
          context.drawImage(image, 0, 0);
          return stream;
        };
      }, data);
      const paste = receiver.getByLabel("邀请链接");
      await paste.fill("https://example.invalid/test");
      const submit = receiver.getByRole("button", { name: "提交配对申请" });
      await expect(submit).toBeDisabled();
      await receiver.getByRole("button", { name: "相机扫码" }).click();
      await expect(submit).toBeEnabled({ timeout: 10000 });
      const decoded = await paste.inputValue();
      await paste.fill("");
      await expect(submit).toBeDisabled();
      await paste.fill(decoded);
      await expect(submit).toBeEnabled();
      await paste.fill("");
      const group = await receiver.evaluate(/** 在同一张图片中并排放置两枚码，不能擅自取第一枚。 */ async (src): Promise<string> => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width * 2;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        context.drawImage(image, image.width, 0);
        return canvas.toDataURL("image/png").split(",")[1];
      }, data);
      const upload = receiver.getByLabel("导入 PNG 原图");
      await upload.setInputFiles({ name: "multiple.png", mimeType: "image/png", buffer: Buffer.from(group, "base64") });
      await expect(receiver.getByText("请确保画面中只有一个清晰的邀请二维码。")).toBeVisible();
      await expect(submit).toBeDisabled();
      await upload.setInputFiles({
        name: "invite.png", mimeType: "image/png", buffer: Buffer.from(data.split(",")[1], "base64"),
      });
      await expect(submit).toBeEnabled({ timeout: 10000 });
      await submitWithDelay(receiver, "join");
      const approval = receiver.getByRole("heading", { name: "请核对配对指纹" });
      await expect(approval).toBeVisible({ timeout: 12000 });
      const fingerprints = await Promise.all([source, receiver].map(
        /** 仅读取当前申请，不把指纹打印到输出。 */
        async (page): Promise<string> => page.locator("section:has(h2) > strong").innerText(),
      ));
      expect(!!fingerprints[0] && fingerprints[0] === fingerprints[1]).toBe(true);
      await approve(receiver, b);
      await expect(receiver.getByRole("article")).toHaveCount(0);
      await approve(source, a);
      const waiting = receiver.getByText("等待首个完整授权窗口");
      await expect(waiting).toBeVisible({ timeout: 25000 });
      await expect(receiver.getByRole("button", { name: "暂停共享" })).toHaveCount(0);
      // 只读接收不在本地生成门店、点位或管理入口，切换方向时卸载摘要。
      await receiver.getByRole("button", { name: "我共享的", exact: true }).click();
      await expect(waiting).toHaveCount(0);
      const local = await receiver.request.get("http://127.0.0.1:3228/api/merchant/shops");
      expect(local.status()).toBe(200);
      expect((await local.json()).shops).toEqual([]);
      await receiver.getByRole("button", { name: "我接收的", exact: true }).click();
      await expect(waiting).toBeVisible();
      if (process.env.FEDERATION_SHOTS) await source.screenshot({ path: join(process.env.FEDERATION_SHOTS, "source.png") });
      if (full) await readWindow(receiver);
      const paused = performance.now();
      await source.getByRole("button", { name: "暂停共享" }).click();
      await receiver.getByRole("article").getByText("已暂停", { exact: true }).waitFor({ timeout: 2000 });
      await expect(receiver.locator("article strong")).toHaveCount(0);
      console.log("点击暂停到 B 端清屏 ms", Math.round(performance.now() - paused));
      await expect(receiver.getByText("已暂停", { exact: true })).toBeVisible({ timeout: 4000 });
      await expect(waiting).toBeHidden();
      await source.getByRole("button", { name: "恢复共享" }).click();
      await dialog.getByLabel("当前管理员密码").fill(a);
      await dialog.getByRole("button", { name: "恢复共享" }).click();
      await expect(waiting).toBeVisible({ timeout: 10000 });
      const settings = await source.context().newPage();
      await settings.goto("http://127.0.0.1:3227/merchant/system?tab=services");
      await settings.getByRole("switch", { name: "关闭门店互联" }).click();
      await settings.getByRole("button", { name: "确认关闭" }).click();
      await expect(waiting).toBeHidden({ timeout: 6500 });
      await expect(source).toHaveURL("http://127.0.0.1:3227/merchant/system?tab=services");
      await disabled(source, "http://127.0.0.1:3227");
      await settings.close();
      await source.getByRole("switch", { name: "启用门店互联" }).click();
      await expect(dialog.getByRole("button", { name: "同意并启用" })).toBeDisabled();
      await expect(dialog.getByRole("checkbox")).not.toBeChecked();
      await dialog.getByRole("checkbox").check();
      await dialog.getByLabel("当前管理员密码").fill(a);
      await dialog.getByRole("button", { name: "同意并启用" }).click();
      await source.getByRole("link", { name: "前往门店互联" }).click();
      await expect(source.getByRole("button", { name: "恢复共享" })).toBeVisible();
      await expect(source.getByRole("button", { name: "暂停共享" })).toHaveCount(0);
    } finally { await receiver.close(); }
  },
);
