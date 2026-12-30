/** B1 上传校验。仅核对签名和容器结构，正文解析、转换失败和原件预览分别处理。 */
import AdmZip from "adm-zip";
import { workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { imageMimeFromBytes } from "./image-mime";

/** 不信任客户端 MIME。核对扩展名、Office 主部件和旧格式的 OLE 流标识，拒绝加密文档和宏工作簿。 */
export function validateWorkspaceFormat(extension: string, bytes: Buffer): void {
  const mismatch = new ShopError(422, "文件内容和扩展名不符，请核对原件格式。");
  const mime = workspaceMimes[extension];
  if (mime?.startsWith("image/")) {
    if (imageMimeFromBytes(bytes) !== mime) throw mismatch;
    return;
  }
  if (extension === ".pdf") {
    if (!bytes.subarray(0, 1024).includes("%PDF-")) throw mismatch;
    return;
  }
  if (bytes.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) {
    if (bytes.includes(Buffer.from("EncryptedPackage\0", "utf16le"))) throw new ShopError(422, "请提供未加密的原件。");
    const streams = extension === ".doc" ? ["WordDocument"] : extension === ".xls" ? ["Workbook", "Book"]
      : extension === ".ppt" ? ["PowerPoint Document"] : [];
    for (const name of streams) if (bytes.includes(Buffer.from(name + "\0", "utf16le"))) return;
    throw mismatch;
  }
  if ([".doc", ".xls", ".ppt"].includes(extension)) throw mismatch;
  const part = extension === ".docx" ? "word/document.xml" : extension === ".xlsx" ? "xl/workbook.xml"
    : extension === ".pptx" ? "ppt/presentation.xml" : undefined;
  if (part) {
    try {
      const zip = new AdmZip(bytes);
      if (zip.getEntryCount() > 2000) throw new ShopError(413, "文件内容项过多，请拆分后上传。");
      if (!zip.getEntry(part) || !zip.getEntry("[Content_Types].xml")) throw mismatch;
      let expanded = 0;
      for (const entry of zip.getEntries()) {
        expanded += entry.header.size;
        if (expanded > 48 * 1024 * 1024) throw new ShopError(413, "文件展开后超过 48 MiB，请拆分后上传。");
        if (entry.header.encrypted || /(^|\/)vbaProject\.bin$/i.test(entry.entryName)) {
          throw new ShopError(422, "请提供未加密且不含宏的文档副本。");
        }
      }
      return;
    } catch (error) {
      if (error instanceof ShopError) throw error;
      throw mismatch;
    }
  }
  // 文本可能带 UTF-16 BOM，其他格式不应含 NUL 或 ZIP/PDF 签名。
  if (bytes.length >= 2 && [0xfffe, 0xfeff].includes(bytes.readUInt16BE(0))) return;
  if (bytes.includes(0) || bytes.subarray(0, 5).toString() === "%PDF-") throw mismatch;
}
