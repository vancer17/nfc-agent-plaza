// @vitest-environment node
/** B1 成果交付。用真实二进制和受限解析进程验证文件内容，再经独立样例库检查下载与续用。 */
import type { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { GET } from "@/app/api/merchant/shops/[id]/diagnosis/workspace/route";
import { workspaceFileLimit, workspaceMimes } from "@/domain/b1/workspace";
import { fieldOwner as owner, fieldShop, finishField, startField } from "@/test/run-field";
import { storeExports } from "./analysis-export";
import { prepareProduct } from "./analysis-product";
import { readRun, writeChat } from "./chat-store";
import { extractDocument } from "./document-text";
import { getWorkspaceItem, shareWorkspaceItem } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 仅替换登录用户读取，资料和会话鉴权通过真实仓储。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

it("保留中文和带符号数值，拒绝伪装后缀、不安全文件名、二进制和 CSV 公式",
  /** 包括带引号的字段、制表符和非打印字符，确保先按 CSV 规则识别列再检查内容。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(15000);
    const bytes = Buffer.from('\uFEFF"渠道,分组",变化,比例\r\n预约,-12.00,+2.3%\r\n');
    expect((await prepareProduct("渠道明细.CSV", bytes, signal)).bytes.equals(bytes)).toBe(true);
    for (const cell of ["=1+1", '"\t@SUM(A1)"', "+SUM(1)", "-1+2", "＝1", " \u200B=2"]) {
      await expect(prepareProduct("结果.csv", Buffer.from("数值\n" + cell), signal)).rejects.toMatchObject({ status: 422 });
    }
    for (const name of ["../测试.txt", "方案.txt\n", "报告.pdf.exe", ".隐藏.txt", "备忘\u202E.txt", "a.html", "a.svg"]) {
      await expect(prepareProduct(name, bytes, signal)).rejects.toMatchObject({ status: 422 });
    }
    await expect(prepareProduct("记录.txt", Buffer.from([0, 255]), signal)).rejects.toMatchObject({ status: 422 });
    await expect(prepareProduct("记录.txt", Buffer.alloc(workspaceFileLimit + 1), signal)).rejects.toMatchObject({ status: 413 });
    await expect(prepareProduct("记录.txt", bytes, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  }, 20000,
);

it("图像真实解码和重编码，保留尺寸而不保留元信息或附加数据",
  /** 对照图像像素、格式与无效输入，不能仅凭标题、签名或模型自报通过。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(8000);
    const pixels = sharp({ create: { width: 610, height: 340, channels: 3, background: "#2b88cc" } });
    const png = await pixels.clone().png().withMetadata().toBuffer();
    const jpeg = await pixels.clone().jpeg().withMetadata().toBuffer();
    const tail = Buffer.from("additional-content");
    for (const [title, raw] of [["趋势.png", png], ["分布.jpg", jpeg], ["热力图.jpeg", jpeg]] as const) {
      const output = await prepareProduct(title, Buffer.concat([raw, tail]), signal);
      const info = await sharp(output.bytes).metadata();
      expect(info).toMatchObject({ width: 610, height: 340, format: raw === png ? "png" : "jpeg" });
      expect(info.exif).toBeUndefined();
      expect(output.bytes.includes(tail)).toBe(false);
    }
    await expect(prepareProduct("封面.jpg", png, signal)).rejects.toMatchObject({ status: 422 });
    await expect(prepareProduct("封面.png", png.subarray(0, 30), signal)).rejects.toMatchObject({ status: 422 });
    const wide = await pixels.resize(12001, 1, { fit: "fill" }).png().toBuffer();
    await expect(prepareProduct("封面.png", wide, signal)).rejects.toMatchObject({ status: 422 });
  },
);

it("复制静态 PDF 页面并保留可检索的文字层，含脚本或嵌入附件的文档不可交付",
  /** 使用压缩对象的真实 PDF，正文可由现有预览器再读取。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(15000);
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText("Revenue 427");
    const plain = Buffer.from(await pdf.save());
    const clean = await prepareProduct("月报.pdf", plain, signal);
    expect((await extractDocument(clean.mime, clean.bytes, signal)).text).toContain("Revenue 427");
    pdf.addJavaScript("test", "1+2");
    await expect(prepareProduct("月报.pdf", Buffer.from(await pdf.save()), signal)).rejects.toMatchObject({ status: 422 });
    const files = await PDFDocument.load(plain);
    await files.attach(Buffer.from("attachment"), "附件.txt");
    await expect(prepareProduct("附件.pdf", Buffer.from(await files.save()), signal)).rejects.toMatchObject({ status: 422 });
    await expect(prepareProduct("无效.pdf", Buffer.from("%PDF-1.5"), signal)).rejects.toMatchObject({ status: 422 });
  }, 20000,
);

it("经营文档和工作簿可继续读取，同一容器嵌入宏、外链或公式后拒绝交付",
  /** 使用有命名空间和真实包内关系的 OOXML，核对实体解码后的链接模式。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(20000);
    const word = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("预约总额 427")] }] }));
    const clean = await prepareProduct("方案.docx", word, signal);
    expect((await extractDocument(clean.mime, clean.bytes, signal)).text).toContain("预约总额 427");
    await expect(prepareProduct("方案.pptx", word, signal)).rejects.toMatchObject({ status: 422 });
    const linked = new AdmZip(word);
    const relation = "word/_rels/document.xml.rels";
    linked.updateFile(relation, Buffer.from(linked.readAsText(relation).replace("</Relationships>",
      '<Relationship Id="x" Type="link" Target="https://example.test" TargetMode="Ext&#101;rnal"/></Relationships>')));
    await expect(prepareProduct("外链.docx", linked.toBuffer(), signal)).rejects.toMatchObject({ status: 422 });
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet("渠道");
    sheet.addRows([["类别", "销售额"], ["预约", 135], ["现场", 292]]);
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    const result = await prepareProduct("渠道.xlsx", bytes, signal);
    const copy = new ExcelJS.Workbook();
    await copy.xlsx.load(new Uint8Array(result.bytes).buffer);
    expect(copy.getWorksheet("渠道")?.getCell("B2").value).toBe(135);
    const macro = new AdmZip(bytes);
    macro.addFile("xl/vbaProject.bin", Buffer.from("macro"));
    await expect(prepareProduct("宏.xlsx", macro.toBuffer(), signal)).rejects.toMatchObject({ status: 422 });
    sheet.getCell("B4").value = { formula: "SUM(B2:B3)", result: 427 };
    await expect(prepareProduct("公式.xlsx", Buffer.from(await book.xlsx.writeBuffer()), signal)).rejects.toMatchObject({ status: 422 });
  }, 25000,
);

it("同名文档逐版发布，已交付的图表仅在有权访问的会话里可再次选用",
  /** 使用真实会话提交、资料下载和跨会话保存，不依据模型生成的链接推断归属。 */
  async (): Promise<void> => {
    const { shop, close } = fieldShop();
    try {
      const signal = AbortSignal.timeout(10000);
      const context = { params: Promise.resolve({ id: shop }) };
      const image = await sharp({ create: { width: 100, height: 80, channels: 3, background: "green" } }).png().toBuffer();
      const chart = await prepareProduct("图表.png", image, signal);
      const first = await prepareProduct("方案.txt", Buffer.from("调价前"), signal);
      const second = await prepareProduct("方案.txt", Buffer.from("调价后"), signal);
      const run = startField(shop, {});
      const sessionId = run.sessionId;
      const [v1, picture] = writeChat(
        /** 只有正式业务终态后才能读取新登记的版本。 */
        (db: DatabaseSync) => storeExports(db, readRun(db, run.runId), [first, chart]),
      );
      finishField(run);
      const next = startField(shop, { sessionId, workspaceFileIds: [v1.id] });
      const [v2] = writeChat(
        /** 新版本另行分配编号，保留上一版的下载地址。 */
        (db: DatabaseSync) => storeExports(db, readRun(db, next.runId), [second]),
      );
      finishField(next);
      expect(v2.version).toBe(2);
      expect(v2.id).not.toBe(v1.id);
      for (const [item, expected] of [[v1, first], [v2, second]] as const) {
        const { downloadUrl } = getWorkspaceItem(owner, shop, { sessionId }, item.id);
        const response = await GET(new Request("https://example.test" + downloadUrl), context);
        expect(response.headers.get("Content-Type")).toBe(workspaceMimes[".txt"]);
        expect(await response.text()).toBe(expected.bytes.toString());
      }
      const input = { workspaceFileIds: [picture.id], imageFileIds: [picture.id] };
      expect(
        /** 未保存到门店的上轮图表不允许其他会话直接认领。 */
        (): void => { startField(shop, input); },
      ).toThrow(expect.objectContaining({ status: 404 }));
      shareWorkspaceItem(owner, shop, { sessionId }, picture.id);
      const reused = startField(shop, input);
      expect(reused.images).toMatchObject([{ id: picture.id, version: 1 }]);
    } finally { close(); }
  }, 15000,
);

it("演示文稿保留页序和内嵌图表数据，图表内部工作簿也要满足相同的交付规则",
  /** 使用最小可预览的包关系测试嵌套工作簿，配合真实 XLSX 的内层校验。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(12000);
    const slides = new AdmZip();
    const location = "ppt/embeddings/data.xlsx";
    const relation = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
    slides.addFile("[Content_Types].xml", Buffer.from('<Types><Override PartName="/ppt/presentation.xml" ContentType="' +
      'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>'));
    slides.addFile("_rels/.rels", Buffer.from('<Relationships><Relationship Id="a" Type="' + relation +
      'officeDocument" Target="ppt/presentation.xml"/></Relationships>'));
    slides.addFile("ppt/presentation.xml", Buffer.from('<presentation xmlns:r="urn:rel"><sldId r:id="b"/></presentation>'));
    slides.addFile("ppt/_rels/presentation.xml.rels", Buffer.from('<Relationships><Relationship Id="b" Type="' + relation +
      'slide" Target="slides/slide1.xml"/></Relationships>'));
    slides.addFile("ppt/slides/slide1.xml", Buffer.from("<sld><p><t>周末成交 427</t></p></sld>"));
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet("周末");
    sheet.addRow([427]);
    slides.addFile(location, Buffer.from(await book.xlsx.writeBuffer()));
    const result = await prepareProduct("复盘.pptx", slides.toBuffer(), signal);
    expect((await extractDocument(result.mime, result.bytes, signal)).text).toContain("周末成交 427");
    sheet.getCell("A1").value = { formula: "1+1", result: 2 };
    slides.updateFile(location, Buffer.from(await book.xlsx.writeBuffer()));
    await expect(prepareProduct("复盘.pptx", slides.toBuffer(), signal)).rejects.toMatchObject({ status: 422 });
  }, 15000,
);
