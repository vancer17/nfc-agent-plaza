/** B1 报告卡只依赖已确认摘要，正文附件仍按业务轮次映射。 */
import {afterEach, expect, it, vi} from "vitest";
import {fireEvent, render, screen, within} from "@testing-library/react";
import {ReportPreviewContext} from "./detail-pane";
import { ReportCard } from "./report-card";
import type { ChatReport } from "@/domain/b1/chat";
import { Answer } from "./answer";

afterEach(()=>vi.unstubAllGlobals());

it("报告作为独立交付卡呈现，正文文件链接保持原位",
  /** 回执控制主报告，正文链接只触发有权查看的附件读取。 */
  async (): Promise<void> => {
  const reportPath="reports/review.html", tablePath="data/issues.csv";
  const media={captured:true,gaps:[],links:[reportPath,tablePath].map((path,i)=>({
    path,item:{id:"item-"+i,title:i?"问题清单.csv":"装修分析.html",kind:"result",mime:i?"text/csv":"text/html",
      size:1024,url:"/preview/"+i,downloadUrl:"/download/"+i},
  }))};
  const net = vi.fn<typeof fetch>().mockResolvedValue(Response.json(media));
  vi.stubGlobal("fetch",net);
  const preview=vi.fn();
  render(<ReportPreviewContext.Provider value={preview}><Answer shopId="shop" sessionId="session" turnId="turn"
    text={"[正式报告](#artifact:"+reportPath+")\n\n[问题清单](#artifact:"+tablePath+")"}/>
    <ReportCard report={{title:"装修分析",fileName:"装修分析.html",html:true,excel:true}} shopId="shop" sessionId="session" turnId="turn"/>
  </ReportPreviewContext.Provider>);
  const card=await screen.findByRole("region",{name:"本轮经营报告"});
  expect(screen.getAllByRole("region",{name:"本轮经营报告"})).toHaveLength(1);
  const reportLink=await screen.findByRole("link",{name:"正式报告"});
  expect(net).toHaveBeenCalledTimes(1);
  expect(reportLink).toHaveAttribute("href","/preview/0");
  expect(screen.queryByRole("link",{name:"下载 正式报告"})).toBeNull();
  expect(screen.getByRole("link",{name:"问题清单"})).toHaveAttribute("href","/preview/1");
  fireEvent.click(within(card).getByRole("button",{name:"查看图文报告：装修分析.html"}));
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({title:"装修分析",excel:true,url:expect.stringContaining("turnId=turn")}));
  fireEvent.click(within(card).getByRole("button",{name:"报告下载选项"}));
  for(const [name,format] of [["下载 PDF","pdf"],["下载 Excel 明细","xlsx"],["下载 Word","docx"]]){
    expect(within(card).getByRole("link",{name}).getAttribute("href")).toContain("format="+format);
  }
});

it("首次归档失败也能独立补件，部分成功时仅开放可用下载",
  /** 一次恢复主报告，一次补齐明细，期间始终使用原会话、原轮次。 */
  async (): Promise<void> => {
    const incomplete: ChatReport = { title: "预约诊断", html: false, excel: false, missing: ["html", "xlsx"] };
    const report = { ...incomplete, html: true, artifactId: crypto.randomUUID(), version: 2, summary: "按两周预约核算。" };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "服务暂不可用" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ report: { ...report, missing: ["xlsx"] } }))
      .mockResolvedValueOnce(Response.json({ report: { ...report, excel: true, missing: [] } }));
    vi.stubGlobal("fetch", request);
    render(<ReportCard report={incomplete} shopId="shop" sessionId="owner" turnId="old"/>);
    expect(screen.queryByRole("button", { name: "报告下载选项" })).toBeNull();
    const repair = screen.getByRole("button", { name: "补齐缺失文件" });
    fireEvent.click(repair);
    expect(await screen.findByRole("alert")).toHaveTextContent("服务暂不可用");
    fireEvent.click(repair);
    await screen.findByText("按两周预约核算。");
    fireEvent.click(screen.getByRole("button", { name: "报告下载选项" }));
    expect(screen.getByRole("link", { name: "下载 PDF" })).toHaveAttribute("href", expect.stringContaining("turnId=old"));
    expect(screen.queryByRole("link", { name: "下载 Excel 明细" })).toBeNull();
    fireEvent.click(repair);
    await screen.findByText("报告文件已补齐。");
    expect(screen.getByRole("link", { name: "下载 Excel 明细" })).toHaveAttribute("href", expect.stringContaining("format=xlsx"));
    expect(screen.queryByRole("button", { name: "补齐缺失文件" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe("/api/merchant/shops/shop/diagnosis/chat/report/repair");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ sessionId: "owner", turnId: "old" });
    }
  },
);
