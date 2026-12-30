/**
 * 工厂单据的本轮投递边界。图片只投递去元数据的单帧 JPEG。
 * 工作簿仅提取表头、显式下拉项和样例类型，不发送文件名、原始行或公式结果。
 */
import { setImmediate } from "node:timers/promises";
import { crc32 } from "node:zlib";
import AdmZip from "adm-zip";
import { SaxesParser } from "saxes";
import sharp from "sharp";
import { factoryUploadLimit } from "../../domain/app-factory/model.ts";
import { RequestError } from "../request.ts";

/** 模型可见的表结构，选项只来自数据验证中的字面量列表。 */
interface Column {
  label: string;
  hint?: "日期" | "数字" | "文本";
  options?: string[];
}

/** 校验容器签名，拒绝动图并限制解码像素、耗时和输出尺寸。 */
async function photo(bytes: Buffer): Promise<string> {
  const format = bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ? "jpeg"
    : bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "png"
    : bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" ? "webp" : null;
  if (!format) throw new RequestError(415, "请选择 JPG、PNG、WebP 格式的单据照片或 XLSX 表格。");
  if (format === "png") {
    // 部分 PNG 解码器会静默取动图第一帧，先检查首个图像块之前的动画控制块。
    let offset = 8;
    for (let i = 0; i < 4096 && offset + 12 <= bytes.length; i++) {
      const name = bytes.toString("latin1", offset + 4, offset + 8);
      if (name === "IDAT") break;
      if (name === "acTL" || i === 4095) throw new RequestError(422, "请选择单帧静态照片。");
      offset += 12 + bytes.readUInt32BE(offset);
    }
  }
  try {
    const source = sharp(bytes, { limitInputPixels: 40_000_000, failOn: "warning" });
    const meta = await source.metadata();
    if (meta.format !== format || (meta.pages ?? 1) !== 1 || meta.width > 16384 || meta.height > 16384) {
      throw new Error("格式或尺寸不支持");
    }
    const image = await source.rotate().resize(1800, 1800, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#fff" }).jpeg({ quality: 87 }).timeout({ seconds: 5 }).toBuffer();
    return "data:image/jpeg;base64," + image.toString("base64");
  } catch {
    throw new RequestError(422, "无法读取照片，请选择清晰的单帧图片，像素不超过 4000 万。");
  }
}

/** 仅解压白名单工作簿部件，限制实际字节，分段解析以允许取消。 */
async function parseXml(zip: AdmZip, path: string, reader: SaxesParser, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const entry = zip.getEntry(path);
  if (!entry || entry.header.encrypted) throw new RequestError(422, "请上传未加密的标准 XLSX 文件。");
  if (entry.header.size > 4 * 1024 * 1024) throw new RequestError(413, "表格内容过多，请只保留表头和少量样例。");
  const bytes = await new Promise<Buffer>(
    /** 采用有解压上限的异步读取接口，解压失败不回显文件路径或内容。 */
    (resolve, reject): void => entry.getDataAsync(
      /** 以中央目录声明的长度和 CRC 核对内容完整性。 */
      (data: Buffer, error?: string): void => {
        if (error || data.length !== entry.header.size || crc32(data) !== entry.header.crc) reject(new Error("工作簿内容损坏"));
        else resolve(data);
      },
    ),
  );
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (xml.includes("<!DOCTYPE")) throw new RequestError(422, "不支持带外部文档定义的表格。");
  const step = 32 * 1024;
  for (let i = 0; i < xml.length; i += step) {
    signal.throwIfAborted();
    reader.write(xml.slice(i, i + step));
    if (i + step < xml.length) await setImmediate();
  }
  reader.close();
}

/** 核对工作簿到唯一可见页的内部关系，不按文件名猜测选择的工作表。 */
async function worksheetPath(zip: AdmZip, signal: AbortSignal): Promise<string> {
  const book = new SaxesParser();
  let sheets = 0, id = "";
  book.on("opentag",
    /** 拒绝隐藏页和多页，防止选中经营者没有打算投递的表。 */
    (tag): void => {
      if (tag.name !== "sheet") return;
      sheets++;
      id = tag.attributes["r:id"];
      if (tag.attributes.state && tag.attributes.state !== "visible") throw new RequestError(422, "请先移除隐藏工作表。");
    },
  );
  await parseXml(zip, "xl/workbook.xml", book, signal);
  if (sheets !== 1 || !id) throw new RequestError(422, "请将目标工作表单独另存为 XLSX。");
  const links = new SaxesParser();
  let path = "";
  links.on("opentag",
    /** 只解析标准 XML 部件的相对或包内绝对地址，拒绝外链与目录跳转。 */
    (tag): void => {
      if (tag.name !== "Relationship" || tag.attributes.Id !== id) return;
      const target = /^(?:\/xl\/)?(worksheets\/sheet\d+\.xml)$/.exec(tag.attributes.Target ?? "");
      if (path || tag.attributes.TargetMode === "External" || !target) throw new RequestError(422, "工作表引用无效。");
      path = "xl/" + target[1];
    },
  );
  await parseXml(zip, "xl/_rels/workbook.xml.rels", links, signal);
  if (!path) throw new RequestError(422, "工作簿中找不到可用的表格。");
  return path;
}

/** 提取单页模板中首行文字和样例列类型，忽略工作表中的动作和外部关系。 */
async function workbook(bytes: Buffer, signal: AbortSignal): Promise<Column[]> {
  const zip = new AdmZip(bytes);
  if (zip.getEntryCount() > 1000 || !zip.getEntry("[Content_Types].xml") || zip.getEntry("xl/vbaProject.bin")) {
    throw new RequestError(422, "请使用无宏的 XLSX 表格。");
  }
  const path = await worksheetPath(zip, signal);
  const strings: string[] = [];
  if (zip.getEntry("xl/sharedStrings.xml")) {
    const pool = new SaxesParser();
    let value = "", text = false;
    pool.on("opentag",
      /** 合并一条共享文字中的富文本片段。 */
      (tag): void => { if (tag.name === "si") value = ""; text = tag.name === "t"; },
    );
    pool.on("text",
      /** 只在本地保留判定列名长度与日期类型所需的前缀。 */
      (part: string): void => { if (text) value = (value + part).slice(0, 65); },
    );
    pool.on("closetag",
      /** 按原始索引排列以解析单元格中的共享引用。 */
      (tag): void => { text = false; if (tag.name === "si") strings.push(value); },
    );
    await parseXml(zip, "xl/sharedStrings.xml", pool, signal);
  }
  const sheet = new SaxesParser();
  const columns = new Map<string, Column>();
  let address = "", type = "", value = "", capture = false, validation = "";
  sheet.on("opentag",
    /** 仅接受普通值和文本表头。下拉合法值单独处理，不展开公式或跨页引用。 */
    (tag): void => {
      if (tag.name === "c") {
        address = tag.attributes.r || "";
        type = tag.attributes.t || "n";
        value = "";
      }
      if (tag.name === "f" && address) throw new RequestError(422, "请将公式转换为普通值后再上传。");
      if (tag.name === "dataValidation" && tag.attributes.type === "list") {
        validation = /^([A-Z]+)\d/.exec(tag.attributes.sqref || "")?.[1] ?? "";
      }
      if (tag.name === "formula1") value = "";
      capture = tag.name === "t" || tag.name === "v" || tag.name === "formula1";
    },
  );
  sheet.on("text",
    /** 不保留超过字段长度限制的样例文本。 */
    (part: string): void => { if (capture) value = (value + part).slice(0, 160); },
  );
  sheet.on("closetag",
    /** 只把表头、样例类型及字面量下拉项写入模型输入。 */
    (tag): void => {
      capture = false;
      if (tag.name === "dataValidation") validation = "";
      if (tag.name === "formula1" && validation && /^"[^"]{1,142}"$/.test(value)) {
        const field = columns.get(validation);
        const options = value.slice(1, -1).split(",");
        if (field && options.length <= 8 && options.every(
          /** 只投递可以作为进度选项的短文本。 */
          (item: string): boolean => item.length > 0 && item.length <= 16,
        )) field.options = options;
      }
      if (tag.name !== "c") return;
      const coordinate = /^([A-Z]+)([1-9])$/.exec(address);
      address = "";
      if (!coordinate || !value) return;
      const [, letter, row] = coordinate;
      const text = type === "s" ? strings[Number(value)]?.trim() : value.trim();
      if (row === "1") {
        if (!text || text.length > 64 || !["s", "inlineStr", "str"].includes(type) || columns.has(letter)) {
          throw new RequestError(422, "首行请使用简短的文字表头。");
        }
        columns.set(letter, { label: text });
      } else {
        const field = columns.get(letter);
        if (field && !field.hint && text) {
          field.hint = type === "d" || /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(text) ? "日期" : type === "n" ? "数字" : "文本";
        }
      }
    },
  );
  await parseXml(zip, path, sheet, signal);
  const labels = new Set<string>();
  for (const field of columns.values()) labels.add(field.label);
  if (labels.size !== columns.size || columns.size < 2 || columns.size > 16) {
    throw new RequestError(422, "请确认首行有 2 至 16 个不重复的列名。");
  }
  return [...columns.values()];
}

/** 每轮只接受一个非空附件。异常时不回退到纯文字，防止凭空生成一份无关应用。 */
export async function factoryMaterial(file: File, signal: AbortSignal): Promise<{ columns?: Column[]; images?: string[] }> {
  signal.throwIfAborted();
  if (!file.size) throw new RequestError(422, "上传的附件为空。");
  if (file.size > factoryUploadLimit) throw new RequestError(413, "单据或表格不能超过 " + factoryUploadLimit / 1048576 + " MiB。");
  const bytes = Buffer.from(await file.arrayBuffer());
  signal.throwIfAborted();
  if (!/\.xlsx$/i.test(file.name)) return { images: [await photo(bytes)] };
  try { return { columns: await workbook(bytes, signal) }; }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof RequestError) throw error;
    throw new RequestError(422, "无法读取工作簿，请检查表格并另存为 XLSX。");
  }
}
