/** 公开报表格式与真实 DuckDB 运算的回归，使用本地样例，不依赖供应商。 */
// @vitest-environment node
import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { analyzeB1Rows } from "./ava";
import { asComparison, readWorkbook, template } from "./workbook";

describe("经营诊断导入与分析", () => {
  it("两期 CSV 模板确认后，修正工时可使上升回到持平",async()=>{
    const imported = asComparison("staffing",await readWorkbook(new File([template("staffing")],"班次.csv")));
    expect(imported.previous).toEqual([160,40]);
    expect((await analyzeB1Rows("staffing",imported.previous,imported.current)).at(-1)?.current).toBe(5);
    expect((await analyzeB1Rows("staffing",imported.previous,[180,45])).at(-1)).toMatchObject({previous:4,current:4});
    expect((await analyzeB1Rows("staffing",imported.previous,[180,0])).at(-1)?.current).toBeNull();
  });
  it("按分计算所填项目差额，保留负值",async()=>{
    const rows=await analyzeB1Rows("cash",[500,20.04,5.02,300],[200.1,40.1,0,200.01]);
    expect(rows.at(-1)).toMatchObject({previous:184.98,current:-40.01});
  });
  it("读取首张 xlsx 的单元格，保留文字编号",async()=>{
    const z = new AdmZip();
    const files:Record<string,string>={
      "[Content_Types].xml":'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
      "_rels/.rels":'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      "xl/workbook.xml":'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="营业表" sheetId="1" r:id="r1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels":'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/worksheets/sheet1.xml":'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>编号</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>0012</t></is></c><c r="B2"><v>1.2</v></c></row></sheetData></worksheet>',
    };
    for (const [name,data] of Object.entries(files)) z.addFile(name,Buffer.from(data));
    expect(await readWorkbook(new File([new Uint8Array(z.toBuffer())],"日报.xlsx"))).toEqual([{编号:"0012",金额:1.2}]);
  });
  it("缺少周期或重复列时提示修正，避免静默覆盖",async()=>{
    expect(()=>asComparison("cash",[])).toThrow("上期和本期");
    await expect(readWorkbook(new File(["a,A\n1,2"],"a.csv"))).rejects.toThrow("唯一");
  });
});
