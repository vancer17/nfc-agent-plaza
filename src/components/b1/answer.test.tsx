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

it("历史客流链接与通用经营依据均在当前会话核对",()=>{
  render(<Answer {...addr} text="[核对客流](#b1-traffic) · [经营依据](#b1-data) · [未知](#unknown)"/>);
  const links=screen.getAllByRole("link");
  expect(links).toHaveLength(2);
  expect(links[0]).toHaveAttribute("href","#b1-traffic");
  expect(links[1]).toHaveAttribute("href","#b1-data");
  for(const link of links)expect(link).not.toHaveAttribute("target");
});

it("内部文件链接只取消跳转，不改写正文、列表或表格",()=>{
  const {container}=render(<Answer {...addr} archiving text={"今日结论。核对记录见：[内部计划](#artifact:plan.yaml)。\n\n## 支撑文件\n\n- [最终结果](#artifact:result.yaml)、[步骤 01 覆盖核对](#artifact:steps/step_01_核对覆盖与口径.yaml)\n\n| 时段 | 人数 | 依据 |\n|---|---|---|\n| 午市 | | [原始步骤](#artifact:steps/scope.yaml) |"}/>);
  expect(container.textContent).toContain("今日结论。核对记录见：内部计划。");
  expect(screen.queryByRole("link",{name:"内部计划"})).toBeNull();
  expect(container.querySelectorAll("ul > li")).toHaveLength(1);
  expect(container.querySelector("ul > li")?.textContent).toBe("最终结果、步骤 01 覆盖核对");
  expect(screen.getAllByRole("cell").map(node=>node.textContent)).toEqual(["午市","","原始步骤"]);
});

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

it("纯附件列表保持普通列表，图片链接仍按原位置打开已有图片",async()=>{
  const a=item("a","A.png","process","image/png"),b=item("b","B.png","process","image/png"),c=item("c","C.png","process","image/png");
  mock(manifest(["a.png","b.png","c.png"],[a,b,c]));
  render(<Answer {...addr} text={"图示：\n\n- [图1](#artifact:a.png)\n- ![图2](#artifact:b.png)\n- **[图3](#artifact:c.png)**"}/>);
  const list=await screen.findByRole("list");
  expect(within(list).getAllByRole("listitem")).toHaveLength(3);
  expect(screen.queryByRole("figure")).toBeNull();
  expect(within(list).getAllByRole("button",{name:/查看图片/})).toHaveLength(3);
  fireEvent.click(within(list).getByRole("button",{name:"查看图片：图2"}));
  expect(within(screen.getByRole("dialog",{name:"图片查看器"})).getByRole("img")).toHaveAttribute("src",b.url);
});

it("句内和独立附件都保留原位链接，不按段落或重复关系重排",async()=>{
  mock(manifest(["p.png","q.png","t.csv","a.html"],[pic,item("q","另一张.png","result","image/png"),csv,html]));
  const {container}=render(<Answer {...addr} text={"[第一张](#artifact:p.png)\n\n另一个主题\n\n![第二张](#artifact:q.png)\n\n配套清单：[可核对的表](#artifact:t.csv)\n\n## 附件\n\n[重复清单](#artifact:t.csv)\n\n[正式报告](#artifact:a.html)"}/>);
  expect(await screen.findByRole("button",{name:"查看图片：第一张"})).toBeVisible();
  expect(screen.getByRole("button",{name:"查看图片：第二张"})).toBeVisible();
  expect(screen.queryByRole("figure")).toBeNull();
  expect(container.querySelectorAll("h2")).toHaveLength(1);
  expect(screen.getByText(/配套清单：/).closest("p")).toHaveTextContent("配套清单：可核对的表");
  expect(screen.getByRole("link",{name:"可核对的表"})).toHaveAttribute("href",csv.url);
  expect(screen.getByRole("link",{name:"重复清单"})).toHaveAttribute("href",csv.url);
  expect(screen.getByRole("link",{name:"正式报告"})).toHaveAttribute("href",html.url);
  fireEvent.click(screen.getByRole("link",{name:"可核对的表"}));
  expect(within(screen.getByRole("dialog",{name:"文件预览"})).getByTitle(csv.title)).toHaveAttribute("src",csv.url);
});


it("内部文件编号在正文链接和预览标题中用正文名称取代",async()=>{
  const opaque=item("internal","0d6654f5d93e4ea2829422c193739527.csv","process","text/csv");
  mock(manifest(["data/processed/entry-by-meal.csv"],[opaque]));
  render(<Answer {...addr} text="[按餐段汇总的入口访问](#artifact:data/processed/entry-by-meal.csv)"/>);
  const link=await screen.findByRole("link",{name:"按餐段汇总的入口访问"});
  expect(link.closest("p")).toBeTruthy();
  expect(link).not.toHaveTextContent(opaque.title);
  fireEvent.click(link);
  const preview=screen.getByRole("dialog",{name:"文件预览"});
  expect(within(preview).getByTitle("按餐段汇总的入口访问")).toHaveAttribute("src",opaque.url);
  expect(preview).not.toHaveTextContent(opaque.title);
});
