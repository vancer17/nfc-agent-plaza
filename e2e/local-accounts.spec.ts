/** 本地经营账号端到端验收。管理员、店员和顾客分属不同浏览器上下文。 */
import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { prepareInstallation } from "../src/server/account/database";

test("从监控深链初始化，分店授权与终端撤销不影响顾客或其他账号",
  /** 使用本机构建、真实页面、Cookie 及隔离数据库，不替换身份或业务路由。 */
  async ({ browser, page, baseURL }, info): Promise<void> => {
    const dir = join(info.project.outputDir, "instance", "accounts");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const worker = await browser.newContext({ baseURL });
    const customer = await browser.newContext({ baseURL });
    try {
      process.env.MERCHANT_ORIGIN = baseURL;
      process.env.MERCHANT_ACCESS_DIR = dir;
      const code = prepareInstallation();
      const admin = randomBytes(18).toString("hex");
      const password = randomBytes(18).toString("hex");
      await page.goto("/merchant/monitor");
      await expect(page).toHaveURL(/\/login\?next=%2Fmerchant%2Fmonitor$/);
      await expect(page.getByRole("button", { name: "手动输入初始化码" })).toBeVisible();
      await page.goto("/login?next=%2Fmerchant%2Fmonitor#setup=" + code);
      await expect(page.locator("[name=username]")).toBeVisible();
      expect(new URL(page.url()).hash).toBe("");
      await page.reload();
      await expect(page.locator("[name=username]")).toBeVisible();
      await expect(page.locator("[name=code]")).toHaveCount(0);
      await page.locator("[name=username]").fill("试验管理员");
      await page.locator("[name=password]").fill(admin);
      await page.locator("[name=confirm]").fill(admin);
      await page.getByRole("button", { name: "创建管理员" }).click();
      await page.getByRole("checkbox", { name: "我已妥善保存恢复码" }).check();
      await page.getByRole("button", { name: "进入工作台" }).click();
      await expect(page).toHaveURL(/\/merchant\/monitor$/);
      await expect(page.getByText("配对码", { exact: false })).toHaveCount(0);
      const headers = { Origin: baseURL! };
      const stores: string[] = [];
      for (const name of ["第一家门店", "第二家门店"]) {
        const result = await page.request.post("/api/merchant/shops", { headers, data: { name, category: "restaurant" } });
        expect(result.status()).toBe(201);
        stores.push((await result.json()).shop.merchant.id);
      }
      await page.goto("/merchant/system?tab=users");
      await page.getByRole("button", { name: "添加用户" }).click();
      const form = page.getByRole("dialog");
      await form.locator("[name=username]").fill("试验店员");
      await form.locator("[name=password]").fill(password);
      for (const name of ["第一家门店", "查看门店与经营数据", "管理门店"])
        await form.getByRole("checkbox", { name, exact: true }).check();
      const live = form.getByRole("checkbox", { name: "查看实时监控" });
      await live.scrollIntoViewIfNeeded();
      const geometry = await form.boundingBox();
      const before = await live.boundingBox();
      await live.check();
      expect(await form.boundingBox()).toEqual(geometry);
      expect(await live.boundingBox()).toEqual(before);
      await expect(form.getByText("可查看的摄像头")).toHaveCount(0);
      await expect(form.locator("[name=currentPassword]")).toHaveCount(0);
      await live.uncheck();
      await form.getByRole("button", { name: "保存" }).click();
      await expect(form).toBeHidden();

      // 刚登录可创建普通账号，高风险设备授权仍需当次复核。
      await page.getByRole("button", { name: "添加用户" }).click();
      await form.locator("[name=username]").fill("设备管理员");
      await form.locator("[name=password]").fill(randomBytes(18).toString("hex"));
      for (const name of ["第一家门店", "查看实时监控", "移除设备"])
        await form.getByRole("checkbox", { name, exact: true }).check();
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await form.getByRole("button", { name: "返回编辑" }).click();
      await expect(form.locator("[name=username]")).toHaveValue("设备管理员");
      await expect(form.getByRole("checkbox", { name: "移除设备" })).toBeChecked();
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await form.locator("[name=currentPassword]").fill("incorrect");
      await form.getByRole("button", { name: "确认保存" }).click();
      await expect(form.getByText("当前账户密码不正确。")).toBeVisible();
      await form.locator("[name=currentPassword]").fill(admin);
      await form.getByRole("button", { name: "确认保存" }).click();
      await expect(form).toBeHidden();
      const staff = await worker.newPage();
      let federationRequests = 0;
      staff.on("request", /** 店员访问门店清单不应读取节点状态。 */ (request): void => {
        if (new URL(request.url()).pathname === "/api/federation") federationRequests++;
      });
      await staff.goto("/merchant/stores");
      await staff.locator("[name=username]").fill("试验店员");
      await staff.locator("[name=password]").fill(password);
      await staff.locator("[type=submit]").click();
      await expect(staff).toHaveURL(/\/merchant\/stores$/);
      await expect(staff.getByText("第一家门店").first()).toBeVisible();
      await expect(staff.getByText("第二家门店")).toHaveCount(0);
      await expect(staff.getByText("用户管理")).toHaveCount(0);
      // 能管理已分配门店的店员即使指定互联页签，也只能访问本地清单。
      await staff.goto("/merchant/stores?tab=federation");
      await expect(staff.getByRole("rowheader", { name: /第一家门店/ })).toBeVisible();
      await expect(staff.getByRole("button", { name: /添加门店|共享客流|本机互联|接收邀请/ })).toHaveCount(0);
      await expect(staff.getByRole("tab", { name: /门店清单|客流共享/ })).toHaveCount(0);
      await expect(staff.getByRole("link", { name: /门店互联|服务管理/ })).toHaveCount(0);
      expect(federationRequests).toBe(0);
      const access = await staff.request.post("/api/federation", { headers, data: { op: "status" } });
      expect(access.status()).toBe(403);
      const denied = await staff.request.get("/api/merchant/shops/" + stores[1]);
      expect([403, 404]).toContain(denied.status());
      expect((await staff.request.get("/api/monitor/channels?shop=" + stores[0])).status()).toBe(403);
      const { account, users, audit } = await (await staff.request.get("/api/account/dashboard")).json();
      expect([users, audit]).toEqual([[], []]);
      const end = await page.request.post("/api/account/revoke", { headers, data: { id: account.sessionId } });
      expect(end.status()).toBe(200);
      expect((await staff.request.get("/api/merchant/shops")).status()).toBe(401);
      expect((await page.request.get("/api/merchant/shops")).status()).toBe(200);
      expect((await customer.request.get("/agents/experience-assistant", { maxRedirects: 0 })).status()).toBe(200);
      expect((await customer.request.get("/api/merchant/shops")).status()).toBe(401);
    } finally {
      await worker.close();
      await customer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
