/** 旧对话中的混合 Markdown、分组媒体和归档状态更新。 */
import {afterEach,expect,it,vi} from "vitest";
import {fireEvent,render,screen,within} from "@testing-library/react";
import {Answer} from "./answer";
import type {WorkspaceItem} from "@/domain/b1/workspace";
import type {TurnMedia} from "./turn-media";

const addr={shopId:"shop",sessionId:"session",turnId:"turn"};
function item(id:string,title:string,kind:WorkspaceItem["kind"],mime:string):WorkspaceItem {
  return {id,title,kind,mime,scope:"session",size:1856,version:2,updatedAt:"",sessionId:"session",turnId:"turn",
    sourcePath:null,sourceNoteId:null,sourceIds:[],url:"/preview/"+id,downloadUrl:"/download/"+id};
}
function manifest(paths:string[],items:(WorkspaceItem|null)[]):TurnMedia {
  return {captured:true,links:paths.map((path,i)=>({path,item:items[i]})),gaps:paths.flatMap((path,i)=>items[i]?[]:[{path,reason:"未登记"}])};
}
const source=item("source","上传原图.jpg","upload","image/jpeg"),pic=item("result","标注图.png","process","image/png");
const csv=item("table","清单.csv","result","text/csv"),html=item("report","结果.html","result","text/html");
function mock(data:TurnMedia){vi.stubGlobal("fetch",vi.fn(async()=>Response.json(data)));}
afterEach(()=>vi.unstubAllGlobals());

it("句内图片、表格和列表说明保留行内格式与标点，点击直达授权版本",async()=>{
  mock(manifest(["uploads/src.jpg","process/result.png","result/table.csv"],[source,pic,csv]));
  render(<Answer {...addr} text={"照片原件在 [门头](#artifact:uploads/src.jpg)、![圈出的位置](#artifact:process/result.png)。之后继续。\n\n| 依据 |\n| --- |\n| [明细](#artifact:result/table.csv) |\n\n- 比较 [另一处引用](#artifact:uploads/src.jpg)。"}/>);
  const link=await screen.findByRole("button",{name:"查看原图：门头"});
  const paragraph=link.closest("p")!;
  expect(paragraph.textContent).toEqual("照片原件在 门头、圈出的位置。之后继续。");
  expect(paragraph.querySelector("img")).toBeNull();
  expect(screen.queryByRole("figure")).toBeNull();
  expect(screen.getByRole("link",{name:"明细"}).closest("td")).toBeTruthy();
  expect(screen.getByRole("button",{name:"查看原图：另一处引用"}).closest("li")).toBeTruthy();
  fireEvent.click(link);
  expect(within(screen.getByRole("dialog",{name:"图片查看器"})).getByRole("img")).toHaveAttribute("src",source.url);
});

it("纯附件列表组成单个带标题的图组。核对补回原先缺失的首图后不移动已选图片",async()=>{
  const paths=["a.png","b.png","c.png"];
  const b=item("b","B.png","process","image/png"),c=item("c","C.png","process","image/png");
  const net=vi.fn().mockResolvedValueOnce(Response.json(manifest(paths,[null,b,c]))).mockResolvedValueOnce(Response.json(manifest(paths,[pic,b,c])));
  vi.stubGlobal("fetch",net);
  render(<Answer {...addr} text={"图示：\n\n- [图1](#artifact:a.png)\n- ![图2](#artifact:b.png)\n- **[图3](#artifact:c.png)**"}/>);
  const figure=screen.getByRole("figure",{name:"回答展示图"});
  await within(figure).findByRole("img",{name:"图2"});
  expect(within(figure).getAllByRole("img")).toHaveLength(1);
  expect(within(figure).getByText("1 / 2 · 图2")).toBeVisible();
  fireEvent.click(within(figure).getByRole("button",{name:"重新核对 图1"}));
  expect(await within(figure).findByText("2 / 3 · 图2")).toBeVisible();
  fireEvent.click(within(figure).getByRole("button",{name:"下一张展示图"}));
  fireEvent.click(within(figure).getByRole("button",{name:"查看大图：图3"}));
  expect(within(screen.getByRole("dialog")).getByRole("img",{name:"图3"})).toHaveAttribute("src",c.url);
});

it("不同主题的图组就近展示，单图没有切换按钮。独立清单有预览和下载，重复交付及已登记报告用行内链接",async()=>{
  mock(manifest(["p.png","q.png","t.csv","a.html"],[pic,item("q","另一张.png","result","image/png"),csv,html]));
  render(<Answer {...addr} reportPaths={["a.html"]} text={"[第一张](#artifact:p.png)\n\n另一个主题\n\n![第二张](#artifact:q.png)\n\n配套清单：[可核对的表](#artifact:t.csv)\n\n## 附件\n\n[重复清单](#artifact:t.csv)\n\n[正式报告](#artifact:a.html)"}/>);
  expect(await screen.findByRole("button",{name:"查看大图：第一张"})).toBeVisible();
  expect(screen.getAllByRole("figure")).toHaveLength(2);
  expect(screen.queryByRole("button",{name:"下一张展示图"})).toBeNull();
  expect(screen.getByRole("link",{name:"下载 可核对的表"})).toHaveAttribute("href",csv.downloadUrl);
  expect(screen.queryByRole("link",{name:"下载 重复清单"})).toBeNull();
  expect(screen.queryByRole("link",{name:"下载 正式报告"})).toBeNull();
  fireEvent.click(screen.getByRole("link",{name:"可核对的表"}));
  expect(within(screen.getByRole("dialog",{name:"文件预览"})).getByTitle(csv.title)).toHaveAttribute("src",csv.url);
});


it("内部文件编号在交付卡和预览标题中用正文名称取代，格式和大小仍可见",async()=>{
  const opaque=item("internal","0d6654f5d93e4ea2829422c193739527.csv","process","text/csv");
  mock(manifest(["data/processed/entry-by-meal.csv"],[opaque]));
  render(<Answer {...addr} text="[按餐段汇总的入口访问](#artifact:data/processed/entry-by-meal.csv)"/>);
  const card=await screen.findByRole("link",{name:"按餐段汇总的入口访问"});
  expect(card.querySelector("strong")).toHaveTextContent("按餐段汇总的入口访问");
  expect(card).toHaveTextContent("CSV · 2 KB");
  expect(card).not.toHaveTextContent(opaque.title);
  fireEvent.click(card);
  const preview=screen.getByRole("dialog",{name:"文件预览"});
  expect(within(preview).getByTitle("按餐段汇总的入口访问")).toHaveAttribute("src",opaque.url);
  expect(preview).not.toHaveTextContent(opaque.title);
});
