/**
 * B1 报告的沙箱预览和离线导出。新报告只包含静态 HTML、内联样式和 SVG。
 * 旧版已归档报告继续在无外联、无会话凭据的独立上下文中完成原生图表绘制。
 */
import { chromium, type Browser, type Page, type Route } from "playwright-core";
import { Document, HeadingLevel, ImageRun, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import { ShopError } from "@/server/shops/http";
import { getServerRuntimeConfig } from "@/config/runtime";

/** 旧报告的 ECharts 脚本和内嵌图片仅能在隔离源内使用。 */
export const reportCsp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'";
/** 业务轮次报告不需要脚本或任何外部资源。 */
export const staticReportCsp = "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

/** 上游两列指标在窄屏会省略金额的后几位。只调整原生模板的移动端样式。 */
export function responsiveReport(html: string): string {
  const css = `<style>@media screen and (max-width:600px){
    .rp-page{padding:10px!important}.rp-hero-inner{padding:18px!important}
    .rp-hero-title{font-size:clamp(21px,5.8vw,32px)!important;line-height:1.3!important}
    .rp-kpi-band{display:grid!important;grid-template-columns:repeat(auto-fit,minmax(min(100%,145px),1fr))!important;gap:8px!important}
    .rp-kpi{min-width:0!important;padding:12px!important}
    .rp-k-num{font-size:clamp(18px,5vw,25px)!important;white-space:normal!important;overflow:visible!important;text-overflow:clip!important;overflow-wrap:anywhere}
    .rp-table-wrap{max-width:100%;overflow-x:auto}
  }</style>`;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, css + "</head>") : css + html;
}

/** 浏览器采集的可见内容，图片仅保留当前页中的顺序号。 */
type Block = {type: "text" | "heading"; text: string} | {type: "table"; rows: string[][]} | {type: "chart"; index: number};

/** 在浏览器内等候字体和旧报告中的图表完成绘制。 */
async function settle(legacy: boolean): Promise<void> {
  await document.fonts.ready;
  // 静态报告的沙箱禁用页面脚本及其动画帧回调，原生 SVG 在字体就绪后即可直接打印。
  if (!legacy) return;
  type Chart = { resize(): void; setOption(options: object): void; getZr(): { flush(): void } };
  const app: Window & { echarts?: { getInstanceByDom(el: Element): Chart | undefined } } = window;
  for (const el of document.querySelectorAll("[_echarts_instance_]")) {
    const chart = app.echarts?.getInstanceByDom(el);
    if (chart) {
      chart.setOption({ animation: false, animationDuration: 0, animationDurationUpdate: 0 });
      chart.resize();
      chart.getZr().flush();
    }
  }
  for (let i = 0; i < 2; i++) await new Promise<number>(
    /** 等待当前帧的样式和下一帧的绘制，不使用固定休眠。 */
    (resolve: (value: number) => void): void => { requestAnimationFrame(resolve); },
  );
}

/** 在隔离页面按文档顺序读取可见段落、行列和图表，保留可编辑的 Word 正文。 */
function visibleBlocks(): Block[] {
  const items: Block[] = [];
  let diagrams = 0;
  /** 表格和图表作为整体收集，避免把图形的文字标签作为重复正文。 */
  function visit(node: Element): void {
    if (!(node instanceof HTMLElement) || !node.getClientRects().length ||
      node.matches("script,style,noscript,button,input,nav,iframe,template,svg") ||
      getComputedStyle(node).visibility === "hidden") return;
    if (node.hasAttribute("_echarts_instance_") || (node.id.startsWith("chart") && node.querySelector("canvas,svg"))) {
      const index = diagrams++;
      node.dataset.b1WordChart = String(index);
      items.push({ type: "chart", index });
      return;
    }
    if (node instanceof HTMLTableElement) {
      const rows: string[][] = [];
      for (const row of node.rows) {
        if (!row.getClientRects().length) continue;
        const cells = [];
        for (const cell of row.cells) cells.push(cell.innerText.trim());
        rows.push(cells);
      }
      if (rows.length) items.push({ type: "table", rows });
      return;
    }
    const heading = /^H[1-6]$/.test(node.tagName);
    if (heading || !node.querySelector(":scope > :is(div,section,main,article,aside,header,footer,h1,h2,h3,h4,h5,h6,p,ul,ol,li,table,canvas,dl,dt,dd)")) {
      const text = node.innerText.trim();
      if (text) items.push({ type: heading ? "heading" : "text", text });
      return;
    }
    for (const child of node.childNodes) {
      if (child instanceof Element) visit(child);
      else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) {
        items.push({ type: "text", text: child.textContent.trim() });
      }
    }
  }
  visit(document.body);
  return items;
}

/** 将真实表格逐列写入可编辑的 Office 单元格，图表从已经离线绘制的节点截图。 */
async function word(page: Page, signal: AbortSignal): Promise<Buffer> {
  const sections: (Paragraph | Table)[] = [];
  for (const block of await page.evaluate(visibleBlocks)) {
    signal.throwIfAborted();
    if (block.type === "table") {
      const rows = [];
      for (const [i, values] of block.rows.entries()) {
        const children = [];
        for (const text of values) children.push(new TableCell({
          children: [new Paragraph({ children: [new TextRun({ text, bold: i === 0 })] })],
        }));
        rows.push(new TableRow({ tableHeader: i === 0, children }));
      }
      sections.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows }));
    } else if (block.type === "chart") {
      const chart = page.locator('[data-b1-word-chart="' + block.index + '"]');
      const rect = await chart.boundingBox();
      if (!rect || rect.height < 5 || rect.width < 5) throw new ShopError(422, "报告图表未能完成绘制，暂时无法导出 Word。");
      const scale = Math.min(1, 560 / rect.width, 680 / rect.height);
      sections.push(new Paragraph({ children: [new ImageRun({ type: "png", data: await page.screenshot({ fullPage: true, clip: rect, timeout: 7000 }),
        transformation: { width: Math.round(rect.width * scale), height: Math.round(rect.height * scale) } })] }));
    } else {
      sections.push(new Paragraph({ text: block.text, heading: block.type === "heading" ? HeadingLevel.HEADING_2 : undefined,
        spacing: { after: 90 } }));
    }
  }
  if (!sections.length) throw new ShopError(422, "报告中没有可以导出的内容。");
  return Packer.toBuffer(new Document({ creator: "B1 经营诊断", title: await page.title(),
    styles: { default: { document: { run: { font: "Noto Sans CJK SC", size: 21 } } } },
    sections: [{ children: sections }] }));
}

/** 只向沙箱主页面提供指定 HTML，所有其他网络请求均中止。超时、取消或渲染失败后回收浏览器。 */
export async function renderReport(
  html: string, format: "pdf" | "docx", signal: AbortSignal, policy: typeof reportCsp | typeof staticReportCsp = reportCsp,
): Promise<Buffer> {
  signal.throwIfAborted();
  const expired = AbortSignal.timeout(45000);
  const deadline = AbortSignal.any([signal, expired]);
  let browser: Browser | undefined, closing: Promise<void> | undefined;
  /** 关闭操作只发起一次，取消和正常收尾共用同一个完成承诺。 */
  function close(): void {
    if (!browser || closing) return;
    closing = browser.close().catch(
      /** 清理异常仅记录类别，不输出浏览器启动参数和报告正文。 */
      (error: unknown): void => { console.warn("[B1] 报告浏览器关闭异常", error instanceof Error ? error.name : "unknown"); },
    );
  }
  try {
    browser = await chromium.launch({
      executablePath: getServerRuntimeConfig().storage.b1ReportChromium, env: { LANG: "zh_CN.UTF-8" },
      chromiumSandbox: true, headless: true, timeout: 15000,
    });
    deadline.throwIfAborted();
    deadline.addEventListener("abort", close, { once: true });
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, serviceWorkers: "block",
      acceptDownloads: false, reducedMotion: "reduce", locale: "zh-CN" });
    const page = await context.newPage();
    const origin = "https://b1-report.invalid/";
    await context.route("**/*",
      /** 仅响应固定虚拟地址的主文档导航，禁止资源引用和表单外联。 */
      async (route: Route): Promise<void> => {
        if (route.request().url() === origin && route.request().isNavigationRequest() && route.request().frame() === page.mainFrame()) {
          await route.fulfill({ status: 200, headers: { "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": policy, "Referrer-Policy": "no-referrer" }, body: html });
        } else await route.abort();
      },
    );
    await page.goto(origin, { waitUntil: "load", timeout: 18000 });
    await page.evaluate(settle, policy === reportCsp);
    if (format === "pdf") {
      // 新报告已自带打印样式。动态样式的加载回调在无脚本沙箱里不会触发。
      if (policy === reportCsp) await page.addStyleTag({ content: "@media print { html,body{height:auto!important;overflow:visible!important} .rp-page{max-width:none!important} .rp-table-wrap{overflow:visible!important} table{max-width:100%} thead{display:table-header-group} tr{break-inside:avoid} }" });
      return await page.pdf({ format: "A4", printBackground: true, scale: 0.88,
        margin: { top: "12mm", bottom: "13mm", left: "10mm", right: "10mm" } });
    }
    const bytes = await word(page, deadline);
    deadline.throwIfAborted();
    return bytes;
  } catch (error) {
    signal.throwIfAborted();
    if (expired.aborted) throw new ShopError(504, "报告导出超时，请重新下载。");
    if (error instanceof ShopError) throw error;
    console.error("[B1] 报告渲染失败", format, error instanceof Error ? error.name : "unknown",
      error instanceof Error ? error.stack?.match(/^ +at .+$/gm)?.slice(0, 3) : undefined);
    throw new ShopError(502, "报告渲染失败，请稍后重试或先查看 HTML 原件。");
  } finally {
    deadline.removeEventListener("abort", close);
    close();
    await closing;
  }
}
