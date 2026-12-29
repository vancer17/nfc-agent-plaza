// @vitest-environment node
/** B1 文档实体验收。使用真实解析进程核对 PDF 文本层、DOCX 主体及损坏原件，不调用外部识别服务。 */
import AdmZip from "adm-zip";
import { Document, Packer, Paragraph } from "docx";
import { expect, it } from "vitest";
import { workspaceMimes } from "@/domain/b1/workspace";
import { extractDocument } from "./document-text";

/** 生成两页最小 PDF 原件，第二页无文本层，交叉引用按真实字节位置构造。 */
function pdf(): Buffer {
  const line = "BT /F1 12 Tf 20 150 Td (Booking 178) Tj ET";
  const blocks = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 300 200] >>",
    "<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> >>",
    "<< /Type /Page /Parent 2 0 R /Resources << >> >>",
    "<< /Length " + line.length + " >>\nstream\n" + line + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  let index = "xref\n0 7\n0000000000 65535 f \n";
  for (const [i, block] of blocks.entries()) {
    index += String(Buffer.byteLength(body)).padStart(10, "0") + " 00000 n \n";
    body += (i + 1) + " 0 obj\n" + block + "\nendobj\n";
  }
  return Buffer.from(body + index + "trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n" + Buffer.byteLength(body) + "\n%%EOF\n");
}

it("PDF 保留页码和正文，未取得文字的页明确报告缺口",
  /** 原件共两页，不能将部分可读误报为整份已覆盖。 */
  async (): Promise<void> => {
    const result = await extractDocument(workspaceMimes[".pdf"], pdf(), AbortSignal.timeout(12000));
    expect(result).toMatchObject({ units: 2, inspected: 2, text: "第 1 页\nBooking 178\n", truncated: false });
    expect(result.limitations.join("")).toContain("1 页未取得文字");
  }, 15000,
);

it("DOCX 保留段落和实体，拒绝自定义实体、错误格式和已取消请求",
  /** 校验文档真实解压、XML 处理以及取消时错误不会被改写为成功。 */
  async (): Promise<void> => {
    const mime = workspaceMimes[".docx"], signal = AbortSignal.timeout(12000);
    const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("东门 & 西门"), new Paragraph("预约 31")] }] }));
    expect(await extractDocument(mime, bytes, signal)).toMatchObject({
      text: "东门 & 西门\n预约 31\n", units: 2, inspected: 2, truncated: false,
    });
    const zip = new AdmZip();
    zip.addFile("word/document.xml", Buffer.from('<!DOCTYPE doc [<!ENTITY test "不可读">]><doc>&test;</doc>'));
    for (const content of [zip.toBuffer(), Buffer.from("非文档")]) {
      await expect(extractDocument(mime, content, signal)).rejects.toMatchObject({ status: 422 });
    }
    await expect(extractDocument(mime, bytes, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  }, 15000,
);
