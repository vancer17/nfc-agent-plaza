/** 同一份原生 HTML 用于店主预览、PDF 及可编辑的 Word；渲染进程无会话凭据和网络资源。 */
import { chromium } from "playwright-core";
import { Document, HeadingLevel, ImageRun, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import { ShopError } from "@/server/shops/http";
import { getServerRuntimeConfig } from "@/config/runtime";

export const reportCsp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'";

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

type Block = {type: "text" | "heading"; text: string} | {type: "table"; rows: string[][]} | {type: "chart"; index: number};
type WordBlock = Paragraph | Table;

export async function renderReport(html: string, format: "pdf" | "docx", signal: AbortSignal): Promise<Buffer> {
  const browser = await chromium.launch({
    executablePath: getServerRuntimeConfig().storage.b1ReportChromium,
    chromiumSandbox: true, headless: true, timeout: 15000,
  });
  const close = () => { void browser.close().catch(() => {}); };
  const expired = AbortSignal.timeout(45000);
  const deadline = AbortSignal.any([signal, expired]);
  deadline.addEventListener("abort", close, { once: true });
  try {
    deadline.throwIfAborted();
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, serviceWorkers: "block",
      acceptDownloads: false, reducedMotion: "reduce", locale: "zh-CN" });
    const page = await context.newPage();
    const origin = "https://b1-report.invalid/";
    await context.route("**/*", async route => {
      if (route.request().url() === origin && route.request().isNavigationRequest() && route.request().frame() === page.mainFrame()) {
        await route.fulfill({ status: 200, headers: { "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": reportCsp, "Referrer-Policy": "no-referrer" }, body: html });
      } else await route.abort();
    });
    await page.goto(origin, { waitUntil: "load", timeout: 18000 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      type Chart = { resize(): void; setOption(options: object): void; getZr(): {flush(): void} };
      const runtime = (window as unknown as {echarts?: {getInstanceByDom(el: Element): Chart | undefined}}).echarts;
      document.querySelectorAll("[_echarts_instance_]").forEach(el => {
        const chart = runtime?.getInstanceByDom(el);
        if (chart) {
          chart.setOption({ animation: false, animationDuration: 0, animationDurationUpdate: 0 });
          chart.resize();
          chart.getZr().flush();
        }
      });
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    if (format === "pdf") {
      await page.addStyleTag({ content: "@media print { html,body{height:auto!important;overflow:visible!important} .rp-page{max-width:none!important} .rp-table-wrap{overflow:visible!important} table{max-width:100%} thead{display:table-header-group} tr{break-inside:avoid} }" });
      return await page.pdf({ format: "A4", printBackground: true, scale: 0.88,
        margin: { top: "12mm", bottom: "13mm", left: "10mm", right: "10mm" } });
    }

    const blocks = await page.evaluate((): Block[] => {
      const items: Block[] = [];
      let diagrams = 0;
      function visit(node: Element) {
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
          const rows = Array.from(node.rows).filter(r => r.getClientRects().length).map(r => Array.from(r.cells, c => c.innerText.trim()));
          if (rows.length) items.push({type: "table", rows});
          return;
        }
        const text = node.innerText.trim();
        const heading = /^H[1-6]$/.test(node.tagName);
        if (heading || !Array.from(node.children).some(e => e.matches("div,section,main,article,aside,header,footer,h1,h2,h3,h4,h5,h6,p,ul,ol,li,table,canvas,dl,dt,dd"))) {
          if (text) items.push({type: heading ? "heading" : "text", text});
          return;
        }
        for (const child of node.childNodes) {
          if (child instanceof Element) visit(child);
          else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) {
            items.push({type: "text", text: child.textContent.trim()});
          }
        }
      }
      visit(document.body);
      return items;
    });

    const sections: WordBlock[] = [];
    for (const block of blocks) {
      if (block.type === "table") {
        sections.push(new Table({width: {size: 100, type: WidthType.PERCENTAGE},
          rows: block.rows.map((row, index) => new TableRow({tableHeader: index === 0, children: row.map(value =>
            new TableCell({ children: [new Paragraph({ children: [new TextRun({text: value, bold: index === 0})] })] })
          )})) }));
      } else if (block.type === "chart") {
        const chart = page.locator('[data-b1-word-chart="' + block.index + '"]');
        const rect = await chart.boundingBox();
        if (!rect || rect.height < 5 || rect.width < 5) continue;
        const scale = Math.min(1, 560 / rect.width, 680 / rect.height);
        sections.push(new Paragraph({ children: [new ImageRun({type: "png", data: await chart.screenshot({timeout: 7000}),
          transformation: {width: Math.round(rect.width * scale), height: Math.round(rect.height * scale)} })] }));
      } else {
        sections.push(new Paragraph({ text: block.text, heading: block.type === "heading" ? HeadingLevel.HEADING_2 : undefined,
          spacing: { after: 90 } }));
      }
    }
    if (!sections.length) throw new ShopError(422, "报告中没有可以导出的内容。");
    return await Packer.toBuffer(new Document({creator: "B1 经营诊断", title: await page.title(),
      styles: {default: {document: {run: {font: "Noto Sans CJK SC", size: 21}}}},
      sections: [{ children: sections }]}));
  } catch (error) {
    if (expired.aborted) throw new ShopError(504, "报告导出超时，请重新下载。");
    throw error;
  } finally {
    deadline.removeEventListener("abort", close);
    await browser.close();
  }
}
