/** B1 文档解析子进程。只从标准输入接收单个已授权原件，按页或正文段落提取文字，绝不执行嵌入内容。 */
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

/** 逐页检查可选择的 PDF 文字，记录未读取或没有文本层的页面。 */
async function readPdf(bytes: Buffer): Promise<Extraction> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(bytes), stopAtErrors: true, verbosity: 0, useSystemFonts: false,
    disableFontFace: true, useWorkerFetch: false, useWasm: false, maxImageSize: 0 });
  try {
    const document = await task.promise;
    const units = document.numPages;
    let text = "", inspected = 0, empty = 0;
    const limitations: string[] = [];
    while (inspected < Math.min(units, 100) && text.length < maxCharacters) {
      const page = await document.getPage(++inspected);
      const content = await page.getTextContent();
      let body = "";
      for (const item of content.items) {
        if ("str" in item) body += item.str + (item.hasEOL ? "\n" : "");
      }
      page.cleanup();
      if (!body.trim()) empty++;
      else text += "第 " + inspected + " 页\n" + body.trim() + "\n";
    }
    if (empty) limitations.push("已检查页面中有 " + empty + " 页未取得文字，扫描件和图片内容未识别。");
    return { text: text.slice(0, maxCharacters), units, inspected, limitations,
      truncated: inspected < units || text.length > maxCharacters };
  } finally { await task.destroy(); }
}

/** 限定 ZIP 成员和解压字节，校验主体的长度与校验和，仅处理文档正文的 WordprocessingML。 */
function readDocx(bytes: Buffer): Extraction {
  const zip = new AdmZip(bytes);
  if (zip.getEntryCount() > 2000) throw new Error("文档目录过大");
  const entries = zip.getEntries();
  const maxBytes = 16 * 1024 * 1024;
  const bodies = entries.filter(
    /** 不通过归档名称写磁盘或打开关联路径。 */
    (entry: AdmZip.IZipEntry): boolean => entry.entryName === "word/document.xml",
  );
  if (bodies.length !== 1) throw new Error("文档目录无效");
  const [body] = bodies;
  const { size, crc, method } = body.header;
  if (body.header.encrypted || size > maxBytes || ![0, 8].includes(method)) throw new Error("正文展开过大或压缩类型未知");
  const xml = body.getData();
  if (xml.length !== size || crc32(xml) !== crc) throw new Error("文档正文不完整");
  const parser = new SaxesParser({ xmlns: true });
  const limitations: string[] = [];
  let text = "", units = 0, inspected = 0, active = false, drawing = false, inBody = false;
  /** 只接受标准和严格版 Word 正文命名空间中的文本。 */
  function word(tag: SaxesTagNS): boolean {
    return tag.uri === "http://schemas.openxmlformats.org/wordprocessingml/2006/main" ||
      tag.uri === "http://purl.oclc.org/ooxml/wordprocessingml/main";
  }
  parser.on("doctype",
    /** 拒绝自定义实体和外部文档定义。 */
    (): never => { throw new Error("文档包含不支持的外部定义"); },
  );
  parser.on("opentag",
    /** 追踪当前正文及非文本内容，不读取链接的目标。 */
    (tag: SaxesTagNS): void => {
      if (!word(tag)) return;
      if (tag.local === "body") inBody = true;
      if (!inBody) return;
      if (tag.local === "p") units++;
      if (["object", "drawing", "pict", "altChunk"].includes(tag.local)) drawing = true;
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
    /** 保留段落边界，核算实际进入提取范围的段落数。 */
    (tag: SaxesTagNS): void => {
      if (!word(tag)) return;
      if (tag.local === "body") inBody = false;
      if (tag.local === "t") active = false;
      if (inBody && tag.local === "p" && text.length <= maxCharacters) { inspected++; text += "\n"; }
    },
  );
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(xml)).close();
  if (drawing) limitations.push("文档含图片或嵌入对象，仅提取了文本。");
  return { text: text.slice(0, maxCharacters), units, inspected, limitations,
    truncated: inspected < units || text.length > maxCharacters };
}

try {
  const bytes = await buffer(process.stdin);
  const result = process.argv[2] === "pdf" ? await readPdf(bytes) : readDocx(bytes);
  process.stdout.write(JSON.stringify(result));
} catch {
  // 原件可能包含敏感内容，禁止将解析器的错误原文传回调用方。
  process.exitCode = 1;
}
