import {afterEach, expect, it, vi} from "vitest";
import {fireEvent, render, screen, within} from "@testing-library/react";
import {ReportPreviewContext} from "./detail-pane";
import {AnswerWithReport} from "./report-card";

afterEach(()=>vi.unstubAllGlobals());

it("报告只占一个独立文件卡，正文引用与同轮 CSV 仍可预览和下载", async()=>{
  const reportPath="reports/review.html", tablePath="data/issues.csv";
  const media={captured:true,gaps:[],links:[reportPath,tablePath].map((path,i)=>({
    path,item:{id:"item-"+i,title:i?"问题清单.csv":"装修分析.html",kind:"result",mime:i?"text/csv":"text/html",
      size:1024,url:"/preview/"+i,downloadUrl:"/download/"+i},
  }))};
  const net=vi.fn(async(input:RequestInfo|URL)=>{
    if(String(input).includes("/chat/report?"))return Response.json({report:{
      title:"装修分析",fileName:"装修分析.html",html:true,excel:true,paths:[reportPath],
    }});
    return Response.json(media);
  });
  vi.stubGlobal("fetch",net);
  const preview=vi.fn();
  render(<ReportPreviewContext.Provider value={preview}><AnswerWithReport enableReport shopId="shop" sessionId="session" turnId="turn"
    text={"[正式报告](#artifact:"+reportPath+")\n\n[问题清单](#artifact:"+tablePath+")"}/></ReportPreviewContext.Provider>);
  const card=await screen.findByRole("region",{name:"本轮经营报告"});
  expect(screen.getAllByRole("region",{name:"本轮经营报告"})).toHaveLength(1);
  const reportLink=await screen.findByRole("link",{name:"正式报告"});
  expect(reportLink).toHaveAttribute("href","/preview/0");
  expect(screen.queryByRole("link",{name:"下载 正式报告"})).toBeNull();
  expect(screen.getByRole("link",{name:"下载 问题清单"})).toHaveAttribute("href","/download/1");
  fireEvent.click(within(card).getByRole("button",{name:"查看图文报告：装修分析.html"}));
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({title:"装修分析",excel:true,url:expect.stringContaining("turnId=turn")}));
  fireEvent.click(within(card).getByRole("button",{name:"报告下载选项"}));
  for(const [name,format] of [["下载 PDF","pdf"],["下载 Excel 明细","xlsx"],["下载 Word","docx"]]){
    expect(within(card).getByRole("link",{name}).getAttribute("href")).toContain("format="+format);
  }
});
