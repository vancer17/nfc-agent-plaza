// @vitest-environment node
/** B1 文档实体验收。使用真实解析进程核对 PDF 文本层、DOCX 主体及损坏原件，不调用外部识别服务。 */
import { randomUUID } from "node:crypto";
import AdmZip from "adm-zip";
import { Document, Packer, Paragraph } from "docx";
import { expect, it, vi } from "vitest";
import { workspaceMimes } from "@/domain/b1/workspace";
import { fieldShop, fieldUpload } from "@/test/run-field";
import { extractDocument } from "./document-text";
import { runTool } from "./run-tools";

vi.mock("@/server/merchant-context",
  /** 模拟登录，其余走实际资料授权和运行路径。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

/** 每页嵌入同一幅图片，可另附一行可选文字，避免用损坏的 PDF 模拟无文本层。 */
function pdf(...lines: string[]): Buffer {
  const blocks = [
    "<< /Type /Catalog /Pages 2 0 R >>", "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n0zz0\nendstream",
  ];
  const pages: string[] = [];
  for (const line of lines) {
    const stream = "q 300 0 0 180 0 20 cm /I Do Q\n" + (line ? "BT /F1 12 Tf 20 5 Td (" + line + ") Tj ET" : "");
    pages.push((blocks.length + 1) + " 0 R");
    blocks.push("<< /Type /Page /Parent 2 0 R /Contents " + (blocks.length + 2) +
      " 0 R /Resources << /Font << /F1 3 0 R >> /XObject << /I 4 0 R >> >> >>",
      "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream");
  }
  blocks[1] = "<< /Type /Pages /Kids [" + pages.join(" ") + "] /Count " + pages.length + " /MediaBox [0 0 300 200] >>";
  let body = "%PDF-1.4\n";
  const size = blocks.length + 1;
  let index = "xref\n0 " + size + "\n0000000000 65535 f \n";
  for (const [i, block] of blocks.entries()) {
    index += String(Buffer.byteLength(body)).padStart(10, "0") + " 00000 n \n";
    body += (i + 1) + " 0 obj\n" + block + "\nendobj\n";
  }
  return Buffer.from(body + index + "trailer\n<< /Size " + size + " /Root 1 0 R >>\nstartxref\n" + Buffer.byteLength(body) + "\n%%EOF\n");
}

it("PDF 保留页码和正文，未取得文字的页明确报告缺口",
  /** 原件共两页，不能将部分可读误报为整份已覆盖。 */
  async (): Promise<void> => {
    const result = await extractDocument(workspaceMimes[".pdf"], pdf("Booking 178", ""), AbortSignal.timeout(12000));
    expect(result).toMatchObject({ units: 2, inspected: 2, text: "第 1 页\nBooking 178\n", truncated: false });
    expect(result.limitations.join("")).toContain("第 2 页未取得文字");
  }, 15000,
);

it.each(["", "1", "Booking 178"])("图片页附加文字「%s」时，实际工具仅返回文字层并提示查看原件",
  /** 返回页码、正文或空串都不能据此断言图中文字已经读完。 */
  async (line: string): Promise<void> => {
    const { shop, close } = fieldShop();
    try {
      const file = new File([new Uint8Array(pdf(line))], "报价.pdf");
      const { job, id } = await fieldUpload(shop, file, "store");
      const result = await runTool(job.access, randomUUID(), { kind: "file", name: "读取文档", input: { id } }, AbortSignal.timeout(12000));
      expect(JSON.parse(result)).toMatchObject({
        status: line ? "partial" : "unavailable", data: { text: line ? "第 1 页\n" + line + "\n" : "" },
        limitations: expect.arrayContaining([expect.stringContaining("未核对图像")]), truncated: false,
      });
      if (line === "1") expect(result).toContain("第 1 页只提取到与页码相同的数字");
      if (!line) expect(result).toContain("仍可渲染原件");
    } finally { close(); }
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
