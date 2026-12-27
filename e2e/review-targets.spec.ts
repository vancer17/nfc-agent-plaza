/** 以隔离门店与临时顾客浏览器验证平台绑定、剪贴板、跳转和店内反馈的边界。 */
import { expect, test as base, type Locator, type Page } from "./fixtures";
import { mockNextDraft } from "./mock-a1-draft";
import type { ReviewTarget } from "../src/domain/a1/schema";
import type { ShopConfig } from "../src/domain/shops";
import { reviewPlatformLinks, reviewPlatformWebUrl } from "../src/lib/review-platforms";
import { REVIEW_FALLBACK_HASH } from "../src/lib/review-target";

/** 使用应用正式生成的标准入口，保留大众点评分享页路径。 */
const targets: ReviewTarget[] = [
  { platform: "dianping", displayName: "大众点评", poiId: "TestBranch" },
  { platform: "meituan", displayName: "美团", poiId: "123456" },
  { platform: "douyin", displayName: "抖音", poiId: "7123456789012345678" },
  { platform: "xiaohongshu", displayName: "小红书", poiId: "65ad00000000000012345678" },
].map(/** 构造带分店资料、尚未核对的解析结果。 */ ({ platform, displayName, poiId }) => ({
  platform, displayName, id: "record-" + platform, poiId, storeName: "云湖小馆", storeAddress: "南湖路 6 号",
  webUrl: reviewPlatformWebUrl(platform, poiId, "TestEncrypt", platform === "dianping" ? "shopshare" : undefined),
  ...reviewPlatformLinks(platform, poiId, "TestEncrypt"),
}));
const launchLabels = ["去大众点评写评价", "去美团写评价", "打开抖音门店", "打开小红书地点"];

/** 每个用例独享门店、点位和浏览器上下文。顾客与商家不能共用登录状态。 */
interface Visit {
  endpoint: string;
  id: string;
  card: string;
  customer: Page;
  mobile: boolean;
  saved: () => Promise<ShopConfig>;
}

const test = base.extend<{ visit: Visit; prebound: number }>({
  prebound: 0,
  visit: async ({ browser, baseURL, request, page, prebound }, provide, info): Promise<void> => {
    const registered = await request.post("/api/merchant/shops", { data: { name: "云湖小馆", category: "restaurant" } });
    expect(registered.ok()).toBeTruthy();
    const draft: ShopConfig = (await registered.json()).shop;
    const id = draft.merchant.id;
    const endpoint = "/api/merchant/shops/" + id;
    const card = draft.cards[0].cardId;
    const active: ShopConfig = { ...draft, status: "active", enabledApps: ["a1"], facts: [], items: [] };
    active.merchant.reviewTargets = targets.slice(0, prebound).map(
      /** 复制场景从已保存的分店进入，绑定界面另有完整用例。 */
      target => ({ ...target, verifiedAt: new Date().toISOString() }),
    );
    expect((await request.put(endpoint, { data: active })).ok()).toBeTruthy();
    const mobile = info.project.name === "chromium-mobile";
    const guest = await browser.newContext({
      baseURL, viewport: page.viewportSize(), isMobile: mobile, hasTouch: mobile,
      userAgent: mobile ? "Mozilla/5.0 (Linux; Android 16) Mobile MicroMessenger/8" : undefined,
    });
    /** 从管理接口重新读取已保存配置，不依赖编辑器草稿。 */
    async function saved(): Promise<ShopConfig> {
      return (await (await request.get(endpoint)).json()).shop;
    }
    try {
      await guest.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL });
      await provide({ endpoint, card, id, customer: await guest.newPage(), mobile, saved });
    } finally {
      await guest.close();
      await request.put(endpoint, { data: { ...await saved(), status: "paused" } });
    }
  },
});

/** 平台点击只上报匿名访问号和平台标识，备用网页不携带顾客文字。 */
async function launch(visit: Visit, scope: Locator, label: string, target: ReviewTarget): Promise<void> {
  const { customer, card, mobile } = visit;
  const recorded = customer.waitForResponse(/** 排除同点位其他进度请求。 */ response =>
    response.url().endsWith("/api/shop-visits/" + card) && response.request().postDataJSON()?.platform === target.platform);
  await scope.getByRole("button", { name: label, exact: true }).click();
  const response = await recorded;
  expect(response.ok()).toBeTruthy();
  expect(Object.keys(response.request().postDataJSON()).sort()).toEqual(["platform", "visitId"]);
  if (mobile) await expect(scope.getByText(/右上角菜单/)).toBeVisible();
  else {
    await expect(scope.getByRole("img")).toHaveCount(1);
    await expect(scope.getByRole("img", { name: target.displayName + " App 直链二维码" })).toBeVisible();
  }
  await expect(scope.getByRole("link", { name: "打开网页版" })).toHaveAttribute("href", target.webUrl);
}

test("四平台逐一绑定、核对与解绑，低分顾客仍可独立打开平台",
  /** 只替换外部平台的解析成功响应，错误输入和整店保存均走真实接口。 */
  async ({ page, visit }): Promise<void> => {
    test.setTimeout(90_000);
    const { endpoint, card, id, customer, mobile, saved } = visit;
    await page.goto("/merchant/stores/" + id + "#store-entries");
    const settings = page.getByRole("button", { name: "评价平台", exact: true });
    const list = page.getByRole("dialog", { name: "第三方评价平台" });
    for (const target of targets) {
      await settings.click();
      await expect(list.getByRole("heading", { level: 3 })).toHaveText(["大众点评", "美团", "抖音", "小红书"]);
      await list.getByRole("button", { name: "绑定" + target.displayName, exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "绑定" + target.displayName });
      const field = drawer.getByLabel("门店分享内容");
      const confirm = drawer.getByRole("button", { name: "确认绑定" });
      await expect(confirm).toHaveCount(0);
      if (target.platform === "dianping") {
        await field.fill("https://example.test/shop");
        await expect(drawer.getByRole("alert")).toContainText("门店详情页");
        await expect(confirm).toHaveCount(0);
      }
      const text = "【云湖小馆】" + target.webUrl;
      await page.route(endpoint + "/review-targets/resolve", /** 自动解析必须提交本次粘贴的完整文本。 */ async route => {
        expect(route.request().postDataJSON()).toEqual({ text });
        await route.fulfill({ json: { target } });
      }, { times: 1 });
      await field.fill(text);
      const preview = drawer.getByRole("region", { name: "核对分店" });
      await expect(preview).toContainText("门店 ID " + target.poiId);
      await expect(preview.getByText(target.targetType === "review" ? "写评价页" : "门店页", { exact: true })).toBeVisible();
      if (!mobile && target.platform === "dianping") {
        await preview.getByRole("button", { name: "试打开" }).click();
        await expect(preview.getByRole("img", { name: "大众点评 App 直链二维码" })).toBeVisible();
      }
      expect(await drawer.evaluate(/** 检查窄屏核对区域。 */ dialog => dialog.scrollWidth <= dialog.clientWidth)).toBeTruthy();
      await confirm.click();
      await expect(drawer).toHaveCount(0);
      await expect(page.getByText("评价平台已更新，保存门店后生效。")).toBeVisible();
    }
    expect((await saved()).merchant.reviewTargets).toEqual([]);
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(page.getByText("门店配置已保存。")).toBeVisible();
    expect((await saved()).merchant.reviewTargets).toEqual(targets.map(
      /** 只有顾客入口实际需要的标准配置进入正式版本。 */
      target => ({ ...target, verifiedAt: expect.any(String) }),
    ));
    await page.reload();
    await settings.click();
    await expect(list.getByText("写评价页", { exact: true })).toHaveCount(2);
    await expect(list.getByText("门店页", { exact: true })).toHaveCount(2);
    const unbind = list.getByRole("button", { name: "解绑抖音" });
    const warning = page.getByRole("dialog", { name: "解绑抖音？" });
    await unbind.click();
    await warning.getByRole("button", { name: "取消" }).click();
    await unbind.click();
    await warning.getByRole("button", { name: "确认解绑" }).click();
    await settings.click();
    await expect(list.getByRole("button", { name: "绑定抖音", exact: true })).toBeVisible();
    await list.getByRole("button", { name: "关闭", exact: true }).click();
    await page.getByRole("button", { name: "取消修改" }).click();
    expect((await saved()).merchant.reviewTargets).toHaveLength(4);

    await customer.goto("/t/" + card + "/experience");
    const open = customer.getByRole("button", { name: "直接去平台", exact: true });
    await expect(open).toBeVisible();
    await customer.getByRole("button", { name: "1 星" }).click();
    const note = customer.getByRole("textbox", { name: "补充感受" });
    await open.click();
    const sheet = customer.getByRole("dialog", { name: "选择评价平台" });
    for (const [index, label] of launchLabels.entries()) await launch(visit, sheet, label, targets[index]);
    // Android Chrome 未安装 App 时会在当前页增加一个没有 history.state 的锚点。
    await customer.evaluate(/** 模拟浏览器进入回退地址。 */ hash => { window.location.hash = hash; }, REVIEW_FALLBACK_HASH);
    await expect.poll(/** 已恢复到初始位置。 */ () => new URL(customer.url()).hash).toBe("");
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "关闭平台选择" }).click();
    await expect(open).toBeFocused();
    await expect(note).toHaveValue("");
    await page.goto("/merchant/touchpoints?shop=" + id);
    const stats = page.locator("section").filter({ has: page.getByRole("heading", { name: "评价平台入口点击" }) });
    await expect(stats.locator("dd")).toHaveText(["1 次", "1 次", "1 次", "1 次"]);
    await page.goto("/merchant/reviews?shop=" + id);
    await expect(page.getByText("暂无反馈", { exact: true })).toBeVisible();
  });

/** 仅在临时顾客上下文写入已知初始值，零标签门店不需要调用模型。 */
async function startOriginal({ customer, card }: Visit): Promise<Locator> {
  await customer.goto("/t/" + card + "/experience");
  await customer.bringToFront();
  await customer.evaluate(/** 每次读剪贴板前先在当前隔离上下文中初始化。 */ () => navigator.clipboard.writeText("测试原文"));
  await customer.getByRole("button", { name: "1 星" }).click();
  return customer.getByRole("textbox", { name: "补充感受" });
}

/** 只收集平台动作或正式反馈，忽略正常访问与步骤上报。 */
function watchActions({ customer, card }: Visit): string[] {
  const actions: string[] = [];
  customer.on("request", /** 正文即使请求失败也视为发起提交。 */ request => {
    if (request.method() !== "POST" || !request.url().endsWith("/api/shop-visits/" + card)) return;
    const body = request.postDataJSON();
    if (body.feedback) actions.push("feedback");
    if (body.platform) actions.push(body.platform);
  });
  return actions;
}

/** 只在上述临时浏览器中核对复制结果。 */
async function expectClipboard(customer: Page, text: string): Promise<void> {
  await expect.poll(/** 等待异步写入完成。 */ () => customer.evaluate(() => navigator.clipboard.readText())).toBe(text);
}

test.describe("多平台评价", /** 可单独复制、放弃选择或复制并前往某个平台。 */ () => {
  test.use({ prebound: 4 });

  test("标签折叠后保留选中项，拍照、更换和移除不改变原文与平台入口",
    /** 手机核对系统相机请求，桌面仅模拟相机权限被拒，使用相册完成选图。 */
    async ({ visit, request }): Promise<void> => {
      const { customer, mobile, endpoint, saved } = visit;
      const labels = ["服务", "菜品", "环境", "上菜速度", "分量", "口味", "价格", "座位", "卫生",
        "排队时间", "停车", "店员推荐", "饮品", "位置", "菜单上有多种口味可以自己搭配", "餐具和桌面收拾得很干净", "带孩子用餐方便，能提供宝宝椅和儿童餐具"];
      const facts = labels.map((label, index) => ({
        id: "choice_" + index, label, dimension: label, itemId: null, enabled: true,
      }));
      expect((await request.put(endpoint, { data: { ...await saved(), facts } })).ok()).toBeTruthy();
      const actions = watchActions(visit);
      const note = await startOriginal(visit);
      const tags = customer.getByRole("group", { name: "体验标签" });
      const chosen = labels.slice(-3).map(name => tags.getByRole("button", { name, exact: true }));
      const more = customer.getByRole("button", { name: "全部 " + labels.length + " 项" });
      await expect(more).toBeVisible();
      await expect(chosen[2]).toBeHidden();
      await more.click();
      for (const tag of chosen) await tag.click();
      await tags.getByRole("button", { name: "环境", exact: true }).click();
      await expect(customer.getByText(/最多选择 3 个体验标签/)).toBeVisible();
      await customer.getByRole("button", { name: "收起", exact: true }).click();
      await expect(more).toBeVisible();
      for (const tag of chosen) {
        await expect(tag).toBeVisible();
        await expect(tag).toHaveAttribute("aria-pressed", "true");
      }

      const initial = customer.viewportSize()!;
      await customer.setViewportSize({ width: 320, height: 640 });
      await expect.poll(() => tags.evaluate(group => {
        const visible = [...group.querySelectorAll("button")].filter(button => getComputedStyle(button).visibility === "visible");
        return new Set(visible.map(button => button.offsetTop)).size;
      })).toBe(2);
      for (const tag of chosen) await expect(tag).toBeVisible();
      await expect.poll(async () => {
        const tools = await customer.getByRole("region", { name: "评价图片" }).boundingBox();
        const submit = await customer.getByRole("button", { name: "AI 帮我写评价" }).boundingBox();
        return Boolean(tools && submit && tools.y + tools.height <= submit.y);
      }).toBe(true);
      await more.click();
      await expect.poll(() => chosen[2].locator("span").evaluate(text => text.scrollHeight <= text.clientHeight)).toBe(true);
      await customer.getByRole("button", { name: "收起", exact: true }).click();
      await customer.setViewportSize(initial);

      const original = "临窗的位置坐得挺舒服。";
      await note.fill(original);
      const info = customer.getByLabel("图片用途", { exact: true });
      const description = customer.getByText(/不保存到门店相册/);
      await expect(description).toBeHidden();
      await info.click();
      await expect(description).toBeVisible();
      await info.click();
      await expect(description).toBeHidden();
      const count = customer.getByText(original.length + "/2000", { exact: true });
      await expect(count).toBeVisible();
      const photo = customer.getByRole("region", { name: "评价图片" });
      const camera = photo.getByRole("button", { name: "拍照", exact: true });
      const album = photo.getByRole("button", { name: "从相册选择" });
      await expect.poll(async () => {
        const input = await note.boundingBox();
        const tools = await photo.boundingBox();
        return Boolean(input && tools && input.y + input.height <= tools.y);
      }).toBeTruthy();
      if (mobile) {
        const capture = customer.waitForEvent("filechooser");
        await camera.click();
        const chooser = await capture;
        expect(await chooser.element().getAttribute("capture")).toBe("environment");
        await chooser.setFiles("public/a2/beef.webp");
      } else {
        await customer.evaluate(() => {
          navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
        });
        await camera.click();
        const dialog = customer.getByRole("dialog", { name: "拍摄门店现场" });
        await expect(dialog.getByRole("alert")).toContainText("相机权限");
        const first = customer.waitForEvent("filechooser");
        await dialog.getByRole("button", { name: "选择已有照片" }).click();
        await (await first).setFiles("public/a2/beef.webp");
      }
      const preview = photo.getByRole("img", { name: "已选照片" });
      await expect(preview).toBeVisible();
      await expect(preview).toHaveAttribute("src", /^blob:/);
      const oldImage = await preview.getAttribute("src");
      await photo.getByRole("button", { name: "更换照片" }).click();
      const replacement = customer.waitForEvent("filechooser");
      await album.click();
      await (await replacement).setFiles("public/a2/window.webp");
      await expect(preview).not.toHaveAttribute("src", oldImage!);
      await expect(note).toHaveValue(original);
      await photo.getByRole("button", { name: "移除图片" }).click();
      await expect(preview).toHaveCount(0);
      await expect(album).toBeVisible();
      await expect(note).toHaveValue(original);
      await expect(count).toBeVisible();
      expect(await customer.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(customer.getByRole("button", { name: "复制原文并前往评价平台" })).toBeEnabled();
      await customer.getByRole("button", { name: "复制原文", exact: true }).click();
      await expectClipboard(customer, original);
      expect(actions).toEqual([]);
    });

  test("只复制最后编辑的内容，取消选择不复制，打开平台不发送给商家",
    /** 重新编辑后旧成功提示消失，选择前不应有点击上报。 */
    async ({ visit, page }): Promise<void> => {
      const { customer, id } = visit;
      const actions = watchActions(visit);
      const editor = await startOriginal(visit);
      const first = "等位时间太久。";
      await editor.fill(first);
      await customer.getByRole("button", { name: "复制原文", exact: true }).click();
      await expect(customer.getByText("原文已复制", { exact: true })).toBeVisible();
      await expectClipboard(customer, first);
      const latest = "等位时间太久，也没有叫号提醒。";
      await editor.fill(latest);
      await expect(customer.getByText("原文已复制", { exact: true })).toHaveCount(0);
      const open = customer.getByRole("button", { name: "复制原文并前往评价平台" });
      const sheet = customer.getByRole("dialog", { name: "选择评价平台" });
      await open.click();
      await sheet.getByRole("button", { name: "关闭平台选择" }).click();
      await expect(open).toBeFocused();
      await expectClipboard(customer, first);
      expect(actions).toEqual([]);
      await open.click();
      await launch(visit, sheet, "复制原文并去大众点评写评价", targets[0]);
      await expect(sheet.getByText(/评价已复制/)).toBeVisible();
      await expectClipboard(customer, latest);
      await sheet.getByRole("button", { name: "关闭平台选择" }).click();
      await expect(editor).toHaveValue(latest);
      await expect(customer.getByRole("button", { name: "仅发送给商家" })).toBeEnabled();
      expect(actions).toEqual(["dianping"]);
      await page.goto("/merchant/reviews?shop=" + id);
      await expect(page.getByText("暂无反馈", { exact: true })).toBeVisible();
    });

  test("一星顾客在结果页直接点平台，复制最终编辑稿，保留原话且不自动发送",
    /** 核对剪贴板、平台点击和发送反馈彼此独立。 */
    async ({ visit }): Promise<void> => {
      const { customer } = visit;
      const actions = watchActions(visit);
      const note = await startOriginal(visit);
      const original = "等了半小时，也没人提醒。";
      const generated = "这次等了半小时，期间没人提醒。";
      const edited = "排队半小时，期间没人提醒，希望增加进度提示。";
      await note.fill(original);
      await mockNextDraft(customer, generated, { stream: true });
      await customer.getByRole("button", { name: "AI 帮我写评价" }).click();
      const editor = customer.getByRole("textbox", { name: "可编辑评价草稿" });
      await expect(editor).toHaveValue(generated);
      await expectClipboard(customer, "测试原文");
      await editor.fill(edited);
      const entry = customer.getByRole("region", { name: "平台评价" });
      for (const label of launchLabels) {
        await expect(entry.getByRole("button", { name: "复制并" + label, exact: true })).toBeVisible();
      }
      expect(await entry.evaluate(section => section.scrollWidth <= section.clientWidth)).toBeTruthy();
      await expect(customer.getByRole("button", { name: /选择评价平台/ })).toHaveCount(0);
      await expectClipboard(customer, "测试原文");
      expect(actions).toEqual([]);
      for (const [index, label] of launchLabels.entries()) {
        await launch(visit, entry, "复制并" + label, targets[index]);
        await expectClipboard(customer, edited);
      }
      await expect(customer.getByRole("dialog", { name: "选择评价平台" })).toHaveCount(0);
      await expect(editor).toHaveValue(edited);
      const revised = edited + "尤其是高峰期。";
      await editor.fill(revised);
      await customer.getByRole("button", { name: "仅复制", exact: true }).click();
      await expectClipboard(customer, revised);
      await customer.getByRole("button", { name: "修改素材" }).click();
      await expect(note).toHaveValue(original);
      expect(actions).toEqual(targets.map(target => target.platform));
    });
});

test.describe("单平台原话", /** 拒绝全部复制途径时允许手动选取或继续直接打开。 */ () => {
  test.use({ prebound: 1 });
  test("剪贴板不可用时保留原话，只有主动选择后才继续打开",
    /** 仅在当前页面模拟拒绝写入，同时验证手动复制和独立发送。 */
    async ({ visit }): Promise<void> => {
      const { customer, card } = visit;
      const actions = watchActions(visit);
      const editor = await startOriginal(visit);
      await customer.evaluate(/** 拒绝同步选区和异步剪贴板写入，保留读取能力用于断言。 */ () => {
        document.execCommand = () => false;
        navigator.clipboard.writeText = async () => { throw new DOMException("已拒绝复制", "NotAllowedError"); };
      });
      const text = "等位太久，希望改进叫号。";
      await editor.fill(text);
      await customer.getByRole("button", { name: "复制原文", exact: true }).click();
      await expect(customer.getByText("已选中文字，请手动复制。")).toBeVisible();
      expect(await editor.evaluate(/** 复制失败时选中整个最终文本。 */ field => {
        const input = field as HTMLTextAreaElement;
        return input.value.slice(input.selectionStart, input.selectionEnd);
      })).toBe(text);
      const entry = customer.getByRole("region", { name: "平台评价" });
      await entry.getByRole("button", { name: "复制原文并去大众点评写评价" }).click();
      await expect(entry.getByRole("textbox", { name: "手动复制评价" })).toHaveValue(text);
      await expect(entry.getByText(/评价已复制/)).toHaveCount(0);
      await expectClipboard(customer, "测试原文");
      expect(actions).toEqual([]);
      await launch(visit, entry, "直接打开大众点评", targets[0]);
      await expect(editor).toHaveValue(text);
      expect(actions).toEqual(["dianping"]);
      const sent = customer.waitForResponse(/** 只有本次明确提交的正文才能匹配。 */ response =>
        response.url().endsWith("/api/shop-visits/" + card) && response.request().postDataJSON()?.feedback?.text === text);
      await customer.getByRole("button", { name: "仅发送给商家" }).click();
      expect((await sent).ok()).toBeTruthy();
      await expect(customer.getByRole("heading", { name: "反馈已送达" })).toBeVisible();
      expect(actions).toEqual(["dianping", "feedback"]);
    });
});
