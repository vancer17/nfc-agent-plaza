// @vitest-environment node
/** B1 混合资料回归。只用合成的门店备忘、提案、结算条款和成本簿，核对受限进程实际输出。 */
import AdmZip from "adm-zip";
import { Document, Packer, Paragraph, Table, TableCell, TableRow } from "docx";
import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { workspaceMimes } from "@/domain/b1/workspace";
import { parseDatasets, readDatasetRows } from "./dataset";
import { extractDocument } from "./document-text";
import { validateWorkspaceFormat } from "./workspace-format";

/** 物理文件序号故意与展示顺序相反，同时包含隐藏页、备注和图表缓存。 */
function proposal(): Buffer {
  const zip = new AdmZip();
  /** 仅写入本次结构核验使用的内部部件。 */
  function part(name: string, body: string): void { zip.addFile(name, Buffer.from(body)); }
  part("[Content_Types].xml", "<Types/>");
  part("ppt/presentation.xml", '<presentation xmlns:r="urn:rel"><sldId r:id="a"/><sldId r:id="b"/></presentation>');
  part("ppt/_rels/presentation.xml.rels", '<Relationships><Relationship Id="a" Target="slides/slide2.xml"/>' +
    '<Relationship Id="b" Target="slides/slide1.xml"/></Relationships>');
  part("ppt/slides/slide2.xml", '<sld show="0"><p><t>讨论稿</t></p></sld>');
  part("ppt/slides/slide1.xml", '<sld><p><t>实付 80 元</t></p><tr><tc><p><t>名额</t></p></tc><tc><p><t>30</t></p></tc></tr><pic/></sld>');
  part("ppt/slides/_rels/slide1.xml.rels", '<Relationships><Relationship Id="c" Target="../notesSlides/notesSlide1.xml"/>' +
    '<Relationship Id="d" Target="../charts/chart1.xml"/></Relationships>');
  part("ppt/notesSlides/notesSlide1.xml", "<notes><p><t>补贴按每单 10 元估算</t></p></notes>");
  part("ppt/charts/chart1.xml", "<chart><ser><pt><v>30</v></pt></ser></chart>");
  return zip.toBuffer();
}

it("四份材料保留容量、提案页序、结算表格和可计算成本，变更价格后仍可复算",
  /** 提案假设与正式条款冲突时，测试使用后者核对贡献。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(15000);
    const memo = await extractDocument(workspaceMimes[".txt"], Buffer.from("\uFEFF最多 18 单，目标 600 元", "utf16le"), signal);
    const slides = await extractDocument(workspaceMimes[".pptx"], proposal(), signal);
    expect(slides.text).toMatch(/第 1 页\n【隐藏页】\n讨论稿\n第 2 页\n实付 80 元\n名额\s+30/);
    expect(slides.text).toContain("【备注】\n补贴按每单 10 元估算");
    expect(slides.text).toContain("【图表缓存，需核对】\n30");
    expect(slides.limitations.join("")).toContain("第 2 页含图片");
    const cells = [];
    for (const value of ["前 12 单", "补贴 10 元", "手续费 5%", "固定费 120 元"]) {
      cells.push(new TableCell({ children: [new Paragraph(value)] }));
    }
    const table = new Table({ rows: [new TableRow({ children: cells })] });
    const doc = await Packer.toBuffer(new Document({ sections: [{ children: [table] }] }));
    const terms = await extractDocument(workspaceMimes[".docx"], doc, signal);
    expect(terms.text).toContain("前 12 单 \t补贴 10 元 \t手续费 5% \t固定费 120 元");
    const book = new ExcelJS.Workbook();
    book.addWorksheet("单次成本").addRows([["用量", "单价"], [2, 3.5], [1, 6], [2, 1], [1, 30]]);
    const [sheet] = await parseDatasets("保养成本.xlsx", Buffer.from(await book.xlsx.writeBuffer()), signal);
    if (!sheet.payload) throw new Error("成本页不可用");
    let cost = 0;
    for (const row of await readDatasetRows(sheet.payload, signal)) cost += Number(row.用量) * Number(row.单价);
    expect(cost).toBe(45);
    const capacity = Number(memo.text.match(/最多 (\d+)/)?.[1]);
    const [limit, subsidy, fee, fixed] = Array.from(terms.text.matchAll(/\d+/g),
      /** 取同一行的四个数值，独立核对原件的列顺序。 */
      (match: RegExpMatchArray): number => Number(match[0]),
    );
    for (const [price, expected] of [[80, 558], [83, 609.3]]) {
      expect(capacity * (price * (1 - fee / 100) - cost) + limit * subsidy - fixed).toBeCloseTo(expected);
    }
  }, 20000,
);

it("支持中文旧编码、长文本末尾，并在上传时识别改后缀的文档",
  /** 不能因预览或首段限制丢失尾部内容，也不能将 ZIP 当作任意 Office 格式。 */
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(10000);
    const text = "甲".repeat(510000) + "结尾";
    const result = await extractDocument(workspaceMimes[".md"], Buffer.from(text), signal);
    expect(result.text.endsWith("结尾")).toBe(true);
    expect(result.truncated).toBe(false);
    const [sheet] = await parseDatasets("示例.csv", Buffer.from("cafdc1bf0a31320a", "hex"), signal);
    expect(sheet.payload?.toString()).toContain("数量");
    const slides = proposal();
    validateWorkspaceFormat(".pptx", slides);
    for (const extension of [".docx", ".xlsx", ".ppt", ".doc", ".xls", ".pdf"]) {
      expect(
        /** 消费端不能仅凭后缀选择解析器。 */
        (): void => validateWorkspaceFormat(extension, slides),
      ).toThrow("扩展名");
    }
  }, 15000,
);

it("带前缀的共享字符串、问题页和超限页不阻塞可计算的其他工作表",
  /** 复现外部导出器使用 x:sst 的工作簿，不采用公式缓存，不截取超限页面。 */
  async (): Promise<void> => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet("公式").addRows([["金额"], [{ formula: "1+2", result: 900 }]]);
    book.addWorksheet("超限").getCell("A20002").value = 1;
    book.addWorksheet("零售库存").addRows([["单号", "数量"], ["007", 12]]);
    const zip = new AdmZip(Buffer.from(await book.xlsx.writeBuffer()));
    const xml = zip.readAsText("xl/sharedStrings.xml").replace('xmlns="', 'xmlns:x="').replace(/<(\/?)(sst|si|t)\b/g, "<$1x:$2");
    zip.updateFile("xl/sharedStrings.xml", Buffer.from(xml));
    const sheets = await parseDatasets("库存.xlsx", zip.toBuffer(), AbortSignal.timeout(10000));
    expect(sheets).toMatchObject([
      { issue: expect.stringContaining("公式"), payload: null },
      { issue: expect.stringContaining("超"), payload: null },
      { sheet: "零售库存", rows: 1, columns: 2 },
    ]);
    expect(sheets[2].payload?.toString()).toContain('["007",12]');
  }, 15000,
);
