/** B1 静态成果检查子进程。输入仅一件候选文件，解析后重建容器，不打开链接、不执行文件中的命令。 */
import { dirname, join, normalize } from "node:path/posix";
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import AdmZip from "adm-zip";
import { parse } from "csv-parse/sync";
import { SaxesParser, type SaxesTagNS, type XMLDecl } from "saxes";
import type { PDFObject } from "pdf-lib";

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** 拒绝不完整或包含活动内容的文件，不把解析器错误与原文传出。 */
function reject(): never { throw new Error("不支持的成果内容"); }

/** 逐条解析 CSV，拒绝表格软件可能解释为公式的单元格，保留有符号数字及百分数。 */
function plain(bytes: Buffer, csv: boolean): Buffer {
  const body = utf8.decode(bytes);
  if (!body.trim() || /[^\P{Cc}\r\n\t]/u.test(body) || body.startsWith("%PDF-")) reject();
  if (!csv) return bytes;
  let rows = 0;
  parse(body, { skip_empty_lines: true, max_record_size: 131072,
    /** 按 CSV 引号和换行规则取出原值，完成检查即可释放该行。 */
    on_record: (row: string[]): null => {
      if (++rows > 200000 || row.length > 1024) reject();
      for (const cell of row) {
        const text = cell.normalize("NFKC").replace(/\p{Cf}/gu, "").trim();
        if (/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?$/i.test(text)) continue;
        if (/^(?:[=+@-]|sep=)|[;\t\r\n]\s*["]?[=+@-]/i.test(text)) reject();
      }
      return null;
    },
  });
  if (!rows) reject();
  return bytes;
}

/** 解析 PDF 对象而非搜索压缩字节。只复制静态页面，保留矢量图和真实文字层。 */
async function pdf(bytes: Buffer): Promise<Buffer> {
  if (bytes.toString("latin1", 0, 5) !== "%PDF-") reject();
  const { PDFDocument, PDFArray, PDFName, PDFDict, PDFStream } = await import("pdf-lib");
  const source = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
  const pages = source.getPages();
  if (!pages.length || pages.length > 200 || source.isEncrypted) reject();
  /** 间接引用本身不递归，逐项遍历对象表可同时核对嵌套字典和压缩对象流。 */
  function check(value: PDFObject, depth: number): void {
    if (depth > 64) reject();
    if (value instanceof PDFStream) {
      if (value.dict.has(PDFName.of("F"))) reject();
      check(value.dict, depth + 1);
    } else if (value instanceof PDFArray) {
      for (const child of value.asArray()) check(child, depth + 1);
    } else if (value instanceof PDFDict) {
      for (const [key, child] of value.entries()) {
        const name = key.decodeText();
        if (/^(AA|AcroForm|XFA|JavaScript|JS|Launch|URI|EmbeddedFiles?|EF|RichMediaContent|Collection|SubmitForm|ImportData)$/i.test(name)) reject();
        if (name === "OpenAction" && !(value.lookup(key) instanceof PDFArray)) reject();
        if (name === "S" || name === "Type" || name === "Subtype") {
          const kind = value.lookup(key);
          if (kind instanceof PDFName && /^(Action|JavaScript|JS|Launch|URI|GoTo[RE]|EmbeddedFile|Filespec|FileAttachment|RichMedia|Movie|Sound|SubmitForm|ImportData|Rendition)$/i.test(kind.decodeText())) reject();
        }
        check(child, depth + 1);
      }
    }
  }
  for (const [, item] of source.context.enumerateIndirectObjects()) check(item, 0);
  const output = await PDFDocument.create();
  for (const page of pages) {
    const { width, height } = page.getSize();
    if (!(width > 0 && height > 0 && width <= 14400 && height <= 14400)) reject();
    page.node.delete(PDFName.Annots);
    page.node.delete(PDFName.of("PresSteps"));
  }
  for (const page of await output.copyPages(source, source.getPageIndices())) output.addPage(page);
  return Buffer.from(await output.save({ addDefaultPage: false }));
}

/** 仅允许自动筛选、打印区域和图表缓存引用本工作簿的静态单元格。 */
function localRange(value: string): boolean {
  return value.length <= 512 && /^(?:'[^'!\[\]\\]+'|[\p{L}\d_.]+)!\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/iu.test(value);
}

/** 逐节点校验 Office 部件。关系只允许包内现有成员，声明命名空间和普通样式不按链接处理。 */
function xmlPart(path: string, content: Buffer, names: Set<string>, main: string, mainType: string): string {
  const parser = new SaxesParser({ xmlns: true });
  let root = "", reference: string | undefined;
  let documentLink = false, documentType = false;
  parser.on("doctype", reject);
  parser.on("processinginstruction", reject);
  parser.on("xmldecl",
    /** 强制本次校验与客户端解析使用相同编码。 */
    (declaration: XMLDecl): void => { if (declaration.encoding && !/^utf-?8$/i.test(declaration.encoding)) reject(); },
  );
  parser.on("opentag",
    /** 只解析结构与动作属性，不以文档中出现关键词为由拒绝普通内容。 */
    (tag: SaxesTagNS): void => {
      root ||= tag.local;
      if (reference !== undefined) reject();
      const field = tag.local;
      if (/^(oleObj(?:ect)?|control|script|altChunk|fldSimple|instrText|delInstrText|externalLink|ddeLink|connection|queryTable|webQuery|formula[12]?|calculatedColumnFormula|totalsRowFormula|dataBinding|attachedTemplate)$/i.test(field)) reject();
      if (field === "f" || field === "definedName") {
        if (field === "f" && !/\/charts\//.test(path)) reject();
        if (field === "definedName" && !/^_xlnm\.(?:_FilterDatabase|Print_Area|Print_Titles)$/.test(tag.attributes.name?.value ?? "")) reject();
        reference = "";
      }
      for (const attr of Object.values(tag.attributes)) {
        if (/^(action|macro|onLoad|onAction)$/i.test(attr.local) && attr.value) reject();
        if (/^(href|src|base)$/i.test(attr.local) && /[:\\]|^\/\//.test(attr.value)) reject();
        if (/^(Type|ContentType)$/i.test(attr.local) && /macroEnabled|vbaProject|activeX|oleObject|externalLink|aFChunk|ms-excel\.(?:intl)?macrosheet/i.test(attr.value)) reject();
      }
      if (path === "[Content_Types].xml" && field === "Override" && tag.attributes.PartName.value === "/" + main) {
        if (tag.attributes.ContentType.value !== mainType || documentType) reject();
        documentType = true;
      }
      if (field === "Relationship") {
        if ((tag.attributes.TargetMode?.value ?? "Internal") !== "Internal") reject();
        const target = decodeURIComponent(tag.attributes.Target.value);
        if (/[:\\?#\p{Cc}]|^\/\//u.test(target)) reject();
        const member = target.startsWith("/") ? target.slice(1) : join(dirname(dirname(path)), target);
        if (!names.has(member)) reject();
        if (path === "_rels/.rels" && tag.attributes.Type.value.endsWith("/officeDocument")) {
          if (member !== main || documentLink) reject();
          documentLink = true;
        }
      }
    },
  );
  /** 只有本地地址需要汇总文本，避免在内存中重复保留整张表格。 */
  function append(text: string): void {
    if (reference !== undefined) {
      if (reference.length + text.length > 512) reject();
      reference += text;
    }
  }
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag",
    /** 引用按完整的解码值匹配，不能利用分段文本隐藏表达式。 */
    (): void => {
      if (reference !== undefined && !localRange(reference)) reject();
      reference = undefined;
    },
  );
  parser.write(utf8.decode(content)).close();
  if (path === "_rels/.rels" && !documentLink) reject();
  if (path === "[Content_Types].xml" && !documentType) reject();
  return root;
}

/** 重新打包验证过的 OOXML。图表内嵌数据仅允许静态工作簿，并与外层共用解压与目录预算。 */
function office(bytes: Buffer, extension: string, budget = { entries: 2000, size: 48 * 1024 * 1024 }): Buffer {
  const [main, root, type] = extension === ".xlsx" ? ["xl/workbook.xml", "workbook", "spreadsheetml.sheet"]
    : extension === ".docx" ? ["word/document.xml", "document", "wordprocessingml.document"]
    : ["ppt/presentation.xml", "presentation", "presentationml.presentation"];
  const mainType = "application/vnd.openxmlformats-officedocument." + type + ".main+xml";
  const archive = new AdmZip(bytes);
  if ((budget.entries -= archive.getEntryCount()) < 0) reject();
  const entries = archive.getEntries();
  const names = new Set<string>(), lower = new Set<string>();
  for (const entry of entries) {
    const name = entry.entryName;
    const { size, encrypted, method } = entry.header;
    if ((budget.size -= size) < 0 || size > 16 * 1024 * 1024 || encrypted || ![0, 8].includes(method)) reject();
    if (!name || lower.has(name.toLowerCase()) || name !== normalize(name) || /^(?:\/|\.\.)|[\\:%?#\p{Cc}]/u.test(name)) reject();
    lower.add(name.toLowerCase());
    if (!entry.isDirectory) names.add(name);
  }
  if (!names.has("[Content_Types].xml") || !names.has("_rels/.rels") || !names.has(main)) reject();
  const output = new AdmZip();
  let hasPage = extension === ".docx";
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const name = entry.entryName;
    let part = entry.getData();
    if (part.length !== entry.header.size || crc32(part) !== entry.header.crc) reject();
    if (/\.(xml|rels)$/.test(name)) {
      const element = xmlPart(name, part, names, main, mainType);
      if (name === main && element !== root) reject();
      if (name === "[Content_Types].xml" && element !== "Types") reject();
      if (extension === ".xlsx" && /^xl\/worksheets\/[^/]+\.xml$/.test(name) && element === "worksheet") hasPage = true;
      if (extension === ".pptx" && /^ppt\/slides\/[^/]+\.xml$/.test(name) && element === "sld") hasPage = true;
    } else if (extension !== ".xlsx" && /^(ppt|word)\/embeddings\/[^/]+\.xlsx$/.test(name)) {
      part = office(part, ".xlsx", budget);
    } else if (/^(ppt|xl)\/printerSettings\/printerSettings\d+\.bin$/.test(name)) {
      // python-pptx 的默认模板带有一份打印参数，只允许小型配置，拒绝复合文档。
      if (part.length > 65536 || part.readUInt32BE() === 0xd0cf11e0) reject();
    } else if (/\.png$/i.test(name)) {
      if (!part.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) reject();
    } else if (/\.jpe?g$/i.test(name)) {
      if (!part.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) reject();
    } else reject();
    output.addFile(name, part);
  }
  if (!hasPage) reject();
  return output.toBuffer();
}

try {
  const bytes = await buffer(process.stdin);
  const extension = process.argv[2];
  const output = extension === ".pdf" ? await pdf(bytes)
    : extension === ".txt" || extension === ".csv" ? plain(bytes, extension === ".csv")
    : [".xlsx", ".docx", ".pptx"].includes(extension) ? office(bytes, extension) : reject();
  process.stdout.write(output);
} catch {
  process.exitCode = 1;
}
