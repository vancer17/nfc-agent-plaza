/**
 * 应用工厂单页试用进程。生产仅在无外网、无业务存储的专用容器中运行，
 * 通过私有 Unix 套接字接收一份虚构页面，捕获浏览器原生提交，绝不自行访问业务系统。
 */
import { once } from "node:events";
import { lstat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { chromium, type Locator, type Route } from "playwright-core";
import { pageInput, pageOutput, type BrowserInput, type BrowserOutput } from "./check.ts";

/** 从实际渲染的页面提取可见文字、横向越界、内部链接及表单字段，不接受模型代码。 */
function snapshot(): BrowserOutput {
  const forms: string[] = [], links: string[] = [];
  for (const [index, form] of Array.from(document.forms).slice(0, 10).entries()) {
    const fields: string[] = [];
    for (const field of form.elements) {
      if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)
          || !field.name || field.type === "hidden" || field.disabled) continue;
      const options: string[] = [];
      if (field instanceof HTMLSelectElement) for (const option of field.options) options.push(option.value + "=" + option.text);
      fields.push(field.name + (field.required ? "*" : "") + ":" + (options.length ? options.join("|") : field.type));
    }
    forms.push((String(index + 1) + " " + form.method + " " + form.getAttribute("action") + " " + fields.join(" ")).slice(0, 900));
  }
  for (const a of Array.from(document.links).slice(0, 12)) links.push((a.textContent + " " + a.getAttribute("href")).slice(0, 200));
  return { forms, links, text: document.body.innerText.trim().slice(0, 1600),
    overflow: document.documentElement.scrollWidth > window.innerWidth + 2 };
}

/** 只按字段本名选取控件，校验浏览器原生类型，保留隐藏值不允许覆盖。 */
async function fill(form: Locator, name: string, value: string): Promise<void> {
  const inputs = form.locator("input:not([type=hidden]),select,textarea");
  for (const input of await inputs.all()) {
    if (await input.getAttribute("name") !== name) continue;
    const kind = await input.evaluate(
      /** 控件类型由 Chromium 解析，拒绝任意文件域。 */
      (el: HTMLElement | SVGElement): string => el instanceof HTMLInputElement ? el.type : el.tagName,
    );
    if (kind === "file") break;
    if (kind === "radio" && await input.getAttribute("value") !== value) continue;
    if (kind === "SELECT") await input.selectOption({ value });
    else if (kind === "checkbox" || kind === "radio") await input.setChecked(!["", "false", "0"].includes(value));
    else await input.fill(value);
    return;
  }
  throw new Error("表单无此可写字段");
}

/** 每次使用独立的无脚本浏览器，外部取消或超时立即回收。 */
async function inspect(input: BrowserInput, signal: AbortSignal, local: boolean): Promise<BrowserOutput> {
  signal.throwIfAborted();
  const origin = "https://draft.invalid", url = origin + input.path;
  // 本地验收使用 Playwright 自带的沙箱。专用容器已隔离网络、文件系统、权限，不要求宿主开启嵌套 namespace。
  const browser = await chromium.launch({ env: { LANG: "zh_CN.UTF-8" }, chromiumSandbox: local,
    executablePath: local ? undefined : "/usr/bin/chromium", timeout: 10000 });
  /** 取消与正常清理都不暴露页面内容。 */
  function close(): void { void browser.close().catch(
    /** 取消路径由 finally 统一等待回收。 */
    (): void => {},
  ); }
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const page = await browser.newPage({ viewport: { width: input.mobile ? 360 : 980, height: 800 }, javaScriptEnabled: false,
      serviceWorkers: "block", acceptDownloads: false, locale: "zh-CN" });
    page.setDefaultTimeout(2400);
    let initial = true;
    let submission: BrowserOutput["submission"];
    await page.route("**/*",
      /** 第一次导航只返回指定页面。后续导航抓取原生编码的表单，不连接任何真实网址。 */
      async (route: Route): Promise<void> => {
        const request = route.request(), path = new URL(request.url()), method = request.method();
        if (!request.isNavigationRequest() || request.frame() !== page.mainFrame() || path.origin !== origin) {
          await route.abort();
          return;
        }
        if (initial && path.href === url && method === "GET") {
          initial = false;
          await route.fulfill({ body: input.html, contentType: "text/html; charset=utf-8",
            headers: { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'" } });
          return;
        }
        if (method === "POST" || method === "GET") submission = {
          path: path.pathname + path.search, method, body: request.postData() ?? undefined,
        };
        await route.fulfill({ contentType: "text/html", body: "ok" });
      },
    );
    await page.goto(url, { timeout: 7000 });
    const result = await page.evaluate(snapshot);
    if (!input.form) return result;
    const form = page.locator("form").nth(input.form - 1);
    if (!await form.count()) return { ...result, failure: "未找到该表单，请核实序号。" };
    for (const { name, value } of input.fields ?? []) {
      try { await fill(form, name, value); } catch {
        return { ...result, failure: "字段 " + name + " 无法填写，请核对字段类型、选项值和所在表单。" };
      }
    }
    try { await form.locator('button:not([type]),button[type="submit"],input[type="submit"]').first().click(); }
    catch { return { ...result, failure: "没有可见的提交按钮，请检查表单组件。" }; }
    if (!submission) {
      const required = await form.locator(":invalid").evaluateAll(
        /** 反馈未通过浏览器校验的控件，不返回文件内容。 */
        (fields: Element[]): string => fields.map(
          /** 收集失败原因对应的字段名。 */
          (field: Element): string => field.getAttribute("name") ?? "",
        ).join("、").slice(0, 200),
      );
      return { ...result, failure: "未提交，请核对必填项和取值范围。" + required };
    }
    return { ...result, submission };
  } finally { signal.removeEventListener("abort", close); await browser.close(); }
}

/** 启动时只回收专属目录中已确认失去监听者的旧套接字。 */
async function prepare(path: string): Promise<void> {
  const directory = await lstat(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) throw new Error("需要私有目录");
  try {
    const file = await lstat(path);
    if (!file.isSocket() || file.uid !== process.getuid?.()) throw new Error("浏览器路径已被占用");
    const client = createConnection(path);
    try {
      await once(client, "connect", { signal: AbortSignal.timeout(2000) });
      throw new Error("浏览器正在运行");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ECONNREFUSED")) throw error;
      await unlink(path);
    } finally { client.destroy(); }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

const local = !!process.argv[2], path = process.argv[2] || "/run/factory-browser/control.sock";
await prepare(path);
let active = false;
const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 },
  /** 单槽串行，调用端断连应终止当前测试。拒绝超大输入和未知路径。 */
  async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (active || request.url !== "/inspect" || request.method !== "POST") { response.writeHead(503).end(); return; }
    active = true;
    const disconnected = new AbortController();
    response.on("close",
      /** 包括在途浏览器任务在内，都要跟随外层回合取消。 */
      (): void => disconnected.abort(),
    );
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        if ((bytes += chunk.length) > 2 * 1024 * 1024) throw new Error("试用页面过大");
        chunks.push(chunk);
      }
      const task = pageInput.parse(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      const result = await inspect(task, AbortSignal.any([disconnected.signal, AbortSignal.timeout(18000)]), local);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(pageOutput.parse(result)));
    } catch (error) {
      console.warn("[应用工厂] 浏览器试用失败", error instanceof Error ? error.name : "unknown");
      response.writeHead(422).end();
    } finally { active = false; }
  },
);
server.listen(path);
await once(server, "listening");
console.info("[应用工厂] 专用浏览器已就绪");
