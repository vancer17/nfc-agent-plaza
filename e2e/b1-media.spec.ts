/** B1 业务会话的附件、来源和报告。浏览器模拟授权回执，实际存储权限另由服务端集成测试核验。 */
import { randomUUID } from "node:crypto";
import type { WorkspaceItem } from "../src/domain/b1/workspace";
import { expect, test, type Page, type Route } from "./fixtures";

test("无模型时仍可回看业务附件、原件与报告，旧续传键与正文路径不发起请求",
  /** 用隔离商户的历史回执核验手机和桌面上的原图浏览、简明进度、文件交付和报告预览。 */
  async ({ page }: { page: Page }): Promise<void> => {
    test.setTimeout(100_000);
    const created = await page.request.post("/api/merchant/shops", { data: { name: "南街门店-" + randomUUID().slice(0, 4), category: "restaurant" } });
    expect(created.status()).toBe(201);
    const shop: string = (await created.json()).shop.merchant.id;
    const sessionId = randomUUID(), turnId = randomUUID(), asOf = new Date().toISOString();
    const base = "/api/merchant/shops/" + shop + "/diagnosis";
    const files: Pick<WorkspaceItem, "id" | "title" | "kind" | "mime" | "url" | "downloadUrl">[] = [];
    for (let i = 1; i <= 4; i++) {
      const id = randomUUID(), url = base + "/workspace?" + new URLSearchParams({ sessionId, id });
      files.push({ id, title: "店面_0" + i + ".png", kind: "upload", mime: "image/png",
        url: url + "&format=preview", downloadUrl: url + "&format=download" });
    }
    const meta = { id: sessionId, title: "门店现场分析", period: "week", asOf, updatedAt: asOf, kind: "diagnosis", status: "done" };
    const previous = { turnId: randomUUID(), question: "店里有哪些资料？", answer: "店里有一张入口照片。", progress: [],
      sources: [{ id: files[0].id, name: "入口照片", stage: "searched", summary: "目录命中" }] };
    const product = randomUUID(), productUrl = base + "/workspace?" + new URLSearchParams({ sessionId, id: product });
    const turn = {
      runId: randomUUID(), turnId, requestId: randomUUID(), evidenceScope: "store", question: "请看一下门头照片。", elapsedMs: 83_000,
      progress: [
        { kind: "tool", text: "正在查看图像" },
        { kind: "tool", text: "正在运行分析程序" },
        { kind: "tool", text: "正在运行分析程序" },
      ],
      workspaceFileIds: files.map(
        /** 本轮只绑定经营者实际选择的文件。 */
        (file: { id: string }): string => file.id,
      ),
      answer: "请核对入口招牌。参考[历史图片](#artifact:uploads/store.png)。",
      report: { title: "门店现场报告", html: true, excel: false, version: 1, artifactId: randomUUID() },
      sources: [
        { id: files[0].id, fileId: files[0].id, name: "入口照片", summary: "已核对商家上传的门头原图。",
          stage: "cited", fileName: files[0].title, version: 1 },
        { id: product, fileId: product, name: "分析成果", generated: true, fileName: "门头建议.xlsx", version: 2, summary: "已登记成果。" },
      ],
    };
    const retired = "b1:run:v1:" + shop + ":" + sessionId;
    await page.addInitScript(
      /** 始终只能恢复业务编号，不能执行旧协议的待提交正文。 */
      (key: string): void => sessionStorage.setItem(key, JSON.stringify({ requestId: "old", payload: "请再次发送" })), retired,
    );
    const unexpected: string[] = [];
    await page.route("**/diagnosis/**",
      /** 只提供会话、上传附件及指定轮次的报告，记录任何意外提交或旧目录访问。 */
      async (route: Route): Promise<void> => {
        const request = route.request(), url = new URL(request.url()), query = url.searchParams;
        if (request.method() === "GET") {
          if (url.pathname === base + "/chat/history") {
            return route.fulfill({ json: query.has("sessionId") ? { session: { ...meta, turns: [previous, turn] } } : { sessions: [meta] } });
          }
          if (url.pathname === base + "/workspace" && query.get("sessionId") === sessionId) {
            if (query.get("view") === "input-files") return route.fulfill({ json: { items: files } });
            if (query.get("format") === "preview" && turn.workspaceFileIds.includes(query.get("id") ?? "")) {
              return route.fulfill({ contentType: "image/png",
                body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAJCAIAAACJ2loDAAAAGElEQVR4nGOUnLqMgRBgIqhiVBEDAwMDAMQgAWYKFMahAAAAAElFTkSuQmCC", "base64") });
            }
          }
          if (url.pathname === base + "/chat/report" && query.get("sessionId") === sessionId &&
              query.get("turnId") === turnId && query.get("format") === "html") {
            return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<h1>门店现场报告</h1><p>请核对入口招牌。</p>" });
          }
        }
        unexpected.push(request.method() + " " + url.pathname);
        return route.abort();
      },
    );
    await page.goto("/agents/operation-diagnosis?" + new URLSearchParams({ shop, sessionId, asOf, period: "week" }));
    const original = page.getByLabel("本条消息的附件"), thumb = original.locator("button[data-photo]");
    await expect(thumb).toHaveCount(4);
    if (process.env.PLAYWRIGHT_EXTERNAL_SERVER !== "1") {
      await expect(page.getByRole("textbox", { name: "想分析的经营问题" })).toBeDisabled();
    }
    const first = await thumb.first().boundingBox(), last = await thumb.last().boundingBox();
    expect(first?.width).toBeLessThanOrEqual(66);
    expect(last?.y).toBeCloseTo(first?.y ?? -1, 0);
    await expect(page.getByText("历史图片", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "历史图片" })).toHaveCount(0);
    await thumb.first().click();
    const dialog = page.getByRole("dialog", { name: "图片查看器" });
    await expect(dialog.getByText("用户原图 · 1 / 4")).toBeVisible();
    await expect(dialog.getByRole("img", { name: files[0].title })).toHaveAttribute("src", files[0].url);
    await expect(dialog.getByRole("link", { name: "下载图片" })).toHaveAttribute("href", files[0].downloadUrl);
    await dialog.getByRole("button", { name: "下一张" }).click();
    await expect(dialog.getByRole("img", { name: files[1].title })).toBeVisible();
    await dialog.getByRole("button", { name: "放大图片" }).click();
    await expect(dialog.getByRole("button", { name: "适应屏幕" })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("link", { name: "下载图片" })).toHaveAttribute("href", files[2].downloadUrl);
    await page.keyboard.press("Escape");
    await expect(thumb.first()).toBeFocused();
    const prior = page.locator("#b1-turn-" + previous.turnId);
    await expect(prior).toContainText(previous.answer);
    await expect(prior.locator("details")).toHaveCount(0);
    const message = page.locator("#b1-turn-" + turnId), processPanel = message.locator("details");
    await expect(processPanel).toHaveCount(1);
    await expect(processPanel).not.toHaveAttribute("open");
    await expect(message.getByRole("link", { name: "下载门头建议.xlsx" })).toHaveAttribute("href", productUrl + "&format=download");
    await expect(message.getByRole("link", { name: /门头建议\.xlsx.*版本 2/ })).toHaveAttribute("href", productUrl + "&format=preview");
    await processPanel.getByText("已思考 1 分 23 秒", { exact: true }).click();
    await expect(processPanel.getByRole("listitem")).toHaveText(["查看图片", "处理数据"]);
    await expect(message).not.toContainText(/资料来源|分析步骤|运行分析程序|已核对商家上传的门头原图/);
    await expect(processPanel.getByRole("link")).toHaveCount(0);
    await page.getByRole("button", { name: "查看图文报告：门店现场报告" }).click();
    await expect(page.frameLocator("iframe[title='门店现场报告']").getByRole("heading")).toHaveText("门店现场报告");
    expect(await page.evaluate(
      /** 手机和桌面均不能横向撑破视口。 */
      (): boolean => document.documentElement.scrollWidth <= window.innerWidth,
    )).toBe(true);
    await page.reload();
    await expect(thumb).toHaveCount(4);
    await expect(processPanel).not.toHaveAttribute("open");
    expect(await page.evaluate(
      /** 刷新不重放实验会话的请求。 */
      (key: string): string | null => sessionStorage.getItem(key), retired,
    )).toBeNull();
    expect(unexpected).toEqual([]);
  },
);

test("广场导航和诊断历史独立开合，跨越桌面断点保留两组入口",
  /** 在真实工作台中确认原有入口、当前页、抽屉互斥和键盘关闭，不依赖模型服务。 */
  async ({ page }: { page: Page }): Promise<void> => {
    const created = await page.request.post("/api/merchant/shops", {
      data: { name: "西街门店-" + randomUUID().slice(0, 4), category: "restaurant" },
    });
    expect(created.status()).toBe(201);
    const shop: string = (await created.json()).shop.merchant.id;
    const desktop = (page.viewportSize()?.width ?? 0) >= 1024;
    if (desktop) await page.setViewportSize({ width: 1024, height: 820 });
    await page.goto("/agents/operation-diagnosis?" + new URLSearchParams({ shop }));
    const navigation = page.getByRole("navigation", { name: "工作台导航" });
    const history = page.getByRole("navigation", { name: "本店会话" });
    const workbook = page.getByRole("button", { name: "分析报表", exact: true });
    const menu = page.getByRole("button", { name: "打开工作台导航" });
    const toggle = page.getByRole("button", { name: "会话列表", exact: true });
    const drawer = page.getByRole("dialog", { name: "本店会话" });
    /** 折叠诊断历史、打开广场抽屉等操作均不减损原有导航。 */
    async function verifyNavigation(): Promise<void> {
      // 逐一核对原有入口和顺序，允许工作台继续增加应用。
      await expect(navigation.getByRole("link")).toContainText([
        "到店评价", "碰卡出片", "碰入会", "经营诊断", "评价回复", "内容工作台",
        "经营总览", "门店管理", "门店监控", "顾客反馈", "数据触点",
      ]);
      await expect(navigation.getByRole("link", { name: "经营诊断" })).toHaveAttribute("aria-current", "page");
    }
    if (desktop) {
      await expect(history).toBeVisible();
      await expect(workbook).toHaveCount(0);
      await verifyNavigation();
      await history.getByRole("button", { name: "收起会话列表" }).click();
      await expect(history).toBeHidden();
      await expect(workbook).toHaveCount(0);
      await verifyNavigation();
      await toggle.click();
      await expect(history).toBeVisible();
      await page.setViewportSize({ width: 1023, height: 820 });
      await expect(menu).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("button", { name: "资料空间", exact: true })).toBeVisible();
    await expect(workbook).toHaveCount(0);
    await expect(page.locator("dialog[open]")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await menu.click();
    await expect(page.getByRole("dialog", { name: "工作台菜单" })).toBeVisible();
    await verifyNavigation();
    await expect(page.locator("dialog[open]")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect(toggle).toBeVisible();
  },
);
