/** B1 文档解析子进程。只从标准输入接收单个已授权原件，按页或正文段落提取文字，绝不执行嵌入内容。 */
import { basename, dirname, join } from "node:path/posix";
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import AdmZip from "adm-zip";
import { SaxesParser, type SaxesTagNS } from "saxes";

/** 一轮只提取有限的文字供分段阅读，图片、页面布局和公式不推断为正文。 */
const maxCharacters = 500000;

/** 返回当前格式的文本、实际检查范围和无法提取的部分。 */
interface Extraction {
  text: string;
  units: number;
  inspected: number;
  limitations: string[];
  truncated: boolean;
}

/** 逐页读取 PDF 文字层。页面有文字也可能包含图像，不能据此推断可见内容完整。 */
async function readPdf(bytes: Buffer): Promise<Extraction> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(bytes), stopAtErrors: true, verbosity: 0, useSystemFonts: false,
    disableFontFace: true, useWorkerFetch: false, useWasm: false, maxImageSize: 0 });
  try {
    const document = await task.promise;
    const units = document.numPages;
    let text = "", inspected = 0;
    const empty: number[] = [], numberOnly: number[] = [];
    const limitations = ["仅检查 PDF 文字层，未核对图像和版面。即使有文字也可能遗漏图中信息，请按需渲染原件页面查看。"];
    while (inspected < Math.min(units, 100) && text.length < maxCharacters) {
      const page = await document.getPage(++inspected);
      const content = await page.getTextContent();
      let body = "";
      for (const item of content.items) {
        if ("str" in item) body += item.str + (item.hasEOL ? "\n" : "");
      }
      page.cleanup();
      body = body.trim();
      if (!body) empty.push(inspected);
      else {
        if (body === String(inspected)) numberOnly.push(inspected);
        text += "第 " + inspected + " 页\n" + body + "\n";
      }
    }

    if (empty.length) limitations.push("第 " + empty.join("、") + " 页未取得文字。");
    if (numberOnly.length) limitations.push("第 " + numberOnly.join("、") + " 页只提取到与页码相同的数字。");
    return { text: text.slice(0, maxCharacters), units, inspected, limitations,
      truncated: inspected < units || text.length > maxCharacters };
  } finally { await task.destroy(); }
}

/** 限定解压总量、重复引用和成员校验和，所有 OOXML 部件仅在内存中访问。 */
function officeParts(bytes: Buffer): (name: string, optional?: boolean) => string {
  const zip = new AdmZip(bytes);
  if (zip.getEntryCount() > 2000) throw new Error("文档目录过大");
  const entries = new Map<string, AdmZip.IZipEntry>();
  let available = 48 * 1024 * 1024;
  for (const entry of zip.getEntries()) {
    if (entries.has(entry.entryName)) throw new Error("文档部件重名");
    entries.set(entry.entryName, entry);
  }
  /** 只读取显式引用的内部 XML，拒绝自定义实体和外部定义。 */
  return (name: string, optional: boolean = false): string => {
    const entry = entries.get(name);
    if (!entry && optional) return "";
    if (!entry || entry.header.encrypted || ![0, 8].includes(entry.header.method)) throw new Error("文档目录无效");
    const { size, crc } = entry.header;
    available -= size;
    if (available < 0 || size > 16 * 1024 * 1024) throw new Error("文档展开过大");
    const xml = entry.getData();
    if (xml.length !== size || crc32(xml) !== crc || xml.includes("<!DOCTYPE")) throw new Error("文档正文不完整");
    return new TextDecoder("utf-8", { fatal: true }).decode(xml);
  };
}

/** 读取正文、标题和表格行，用独立标签区分批注。未渲染的内容不推测页码。 */
function readDocx(bytes: Buffer): Extraction {
  const part = officeParts(bytes), body = part("word/document.xml");
  const limitations: string[] = [];
  let text = "", units = 0, inspected = 0, drawing = false;
  /** Word 正文和批注分区，表格按行列保留分隔。 */
  function read(xml: string, comments: boolean): void {
    const parser = new SaxesParser({ xmlns: true });
    let active = false, inBody = comments, inCell = false, deleted = 0;
    /** 只接受标准和严格版 Word 正文命名空间中的文本。 */
    function word(tag: SaxesTagNS): boolean {
      return tag.uri === "http://schemas.openxmlformats.org/wordprocessingml/2006/main" ||
        tag.uri === "http://purl.oclc.org/ooxml/wordprocessingml/main";
    }
    parser.on("opentag",
      /** 追踪正文范围，不读取链接的目标或被删除的内容。 */
      (tag: SaxesTagNS): void => {
        if (!word(tag)) return;
        if (tag.local === "body") inBody = true;
        if (tag.local === "del") deleted++;
        if (!inBody || deleted) return;
        if (tag.local === "p") units++;
        if (text.length >= maxCharacters) return;
        if (["object", "drawing", "pict", "altChunk"].includes(tag.local)) drawing = true;
        if (tag.local === "pStyle") {
          for (const attr of Object.values(tag.attributes)) {
            if (attr.local === "val" && /^(heading|title|标题)/i.test(attr.value)) text += "【标题】";
          }
        }
        if (tag.local === "tbl") text += "【表格】\n";
        if (tag.local === "tc") inCell = true;
        if (tag.local === "t") active = true;
        if (tag.local === "tab") text += "\t";
        if (tag.local === "br" || tag.local === "cr") text += "\n";
      },
    );
    parser.on("text",
      /** 仅保留文字节点，数值编码和 XML 转义由解析器处理。 */
      (value: string): void => { if (active && text.length < maxCharacters) text += value; },
    );
    parser.on("closetag",
      /** 记录实际进入提取范围的段落数，同一表格行内以制表符区分各列。 */
      (tag: SaxesTagNS): void => {
        if (!word(tag)) return;
        if (tag.local === "del") deleted--;
        if (tag.local === "body") inBody = false;
        if (tag.local === "t") active = false;
        if (deleted || !inBody || text.length > maxCharacters) return;
        if (tag.local === "tc") { text += "\t"; inCell = false; }
        if (tag.local === "tr") text += "\n";
        if (tag.local === "p") { inspected++; text += inCell ? " " : "\n"; }
      },
    );
    parser.write(xml).close();
  }
  read(body, false);
  const comments = part("word/comments.xml", true);
  if (comments && text.length < maxCharacters) {
    const before = text;
    text += "【批注】\n";
    const length = text.length;
    read(comments, true);
    if (text.length === length) text = before;
  }
  if (drawing) limitations.push("文档含图片或嵌入对象，仅提取了文本。");
  return { text: text.slice(0, maxCharacters), units, inspected, limitations,
    truncated: inspected < units || text.length > maxCharacters };
}

/** 依据 presentation 关系表恢复幻灯片顺序，区分正文、隐藏页、图表缓存和备注。 */
function readPptx(bytes: Buffer): Extraction {
  const part = officeParts(bytes);
  const limitations: string[] = [], order: string[] = [];
  /** 忽略外链，仅解析包内一层关系。 */
  function relations(path: string): Map<string, string> {
    const result = new Map<string, string>();
    const xml = part(join(dirname(path), "_rels", basename(path) + ".rels"), true);
    if (!xml) return result;
    const parser = new SaxesParser({ xmlns: true });
    parser.on("opentag",
      /** 从幻灯片、备注和图表的内部关系中取目标，绝不发起网络访问。 */
      (tag: SaxesTagNS): void => {
        if (tag.local !== "Relationship" || tag.attributes.TargetMode?.value === "External") return;
        const target = tag.attributes.Target.value;
        const name = target.startsWith("/") ? target.slice(1) : join(dirname(path), target);
        if (/^ppt\/(slides|notesSlides|charts)\/[^/]+\.xml$/.test(name)) result.set(tag.attributes.Id.value, name);
      },
    );
    parser.write(xml).close();
    return result;
  }
  const manifest = "ppt/presentation.xml", links = relations(manifest);
  const parser = new SaxesParser({ xmlns: true });
  parser.on("opentag",
    /** 使用关系编号匹配实际顺序，不按 slideNN.xml 排序。 */
    (tag: SaxesTagNS): void => {
      if (tag.local !== "sldId") return;
      for (const attr of Object.values(tag.attributes)) {
        if (attr.local === "id" && attr.prefix) order.push(links.get(attr.value) ?? "");
      }
    },
  );
  parser.write(part(manifest)).close();
  if (!order.length) throw new Error("缺少幻灯片目录");
  let text = "", inspected = 0;
  /** 按形状和段落收集文字，图表仅标注提取到的缓存点。 */
  function section(path: string, chart: boolean = false): string {
    const reader = new SaxesParser({ xmlns: true });
    let output = "", active = false, hidden = false, picture = false, cell = false;
    reader.on("opentag",
      /** 标记隐藏页、标题占位符和未识别的图像。 */
      (tag: SaxesTagNS): void => {
        if (tag.local === "sld") hidden = ["0", "false"].includes(tag.attributes.show?.value);
        if (tag.local === "pic" || tag.local === "oleObj") picture = true;
        if (tag.local === "ph" && ["title", "ctrTitle"].includes(tag.attributes.type?.value)) output += "【标题】";
        if (tag.local === "tc") cell = true;
        if (tag.local === "br") output += "\n";
        if (tag.local === "t" || (chart && tag.local === "v")) active = true;
      },
    );
    reader.on("text",
      /** 跳过形状布局、公式和关联路径。 */
      (value: string): void => { if (active && output.length < maxCharacters) output += value; },
    );
    reader.on("closetag",
      /** 一行保留各单元格，图表序列逐行分开。 */
      (tag: SaxesTagNS): void => {
        if (tag.local === "t" || tag.local === "v") active = false;
        if (tag.local === "tc") { output += "\t"; cell = false; }
        if (tag.local === "p") output += cell ? " " : "\n";
        if (tag.local === "tr" || tag.local === "ser") output += "\n";
        if (tag.local === "pt") output += " ";
      },
    );
    reader.write(part(path)).close();
    if (picture) limitations.push("第 " + inspected + " 页含图片或嵌入对象，未核实图像内容。");
    return (hidden ? "【隐藏页】\n" : "") + output.trim() + "\n";
  }
  while (inspected < Math.min(order.length, 200) && text.length < maxCharacters) {
    const path = order[inspected++];
    text += "第 " + inspected + " 页\n";
    try {
      if (!path.startsWith("ppt/slides/")) throw new Error("幻灯片关系无效");
      text += section(path);
      for (const target of relations(path).values()) {
        if (text.length >= maxCharacters) break;
        if (target.startsWith("ppt/notesSlides/")) text += "【备注】\n" + section(target);
        if (target.startsWith("ppt/charts/")) text += "【图表缓存，需核对】\n" + section(target, true);
      }
    } catch { limitations.push("第 " + inspected + " 页未完整提取。"); }
  }
  return { text: text.slice(0, maxCharacters), units: order.length, inspected, limitations,
    truncated: inspected < order.length || text.length > maxCharacters };
}

try {
  const bytes = await buffer(process.stdin);
  const result = process.argv[2] === "pdf" ? await readPdf(bytes) : process.argv[2] === "pptx" ? readPptx(bytes) : readDocx(bytes);
  process.stdout.write(JSON.stringify(result));
} catch {
  // 原件可能包含敏感内容，禁止将解析器的错误原文传回调用方。
  process.exitCode = 1;
}
