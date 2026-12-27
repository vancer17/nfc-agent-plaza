/** 通过工作台会话入口，核对管理请求、正文草稿和标题在同一次操作中保持一致。 */
import { afterEach, beforeAll, afterAll, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { HistoryDetail } from "@/domain/b1/history";
import { DiagnosisChat } from "./session-workspace";

// jsdom 未实现原生对话框的顶层显示；浏览器验收另行覆盖遮罩及焦点行为。
const needsDialog=typeof HTMLDialogElement.prototype.showModal!=="function";
beforeAll(()=>{
  if(needsDialog)Object.defineProperties(HTMLDialogElement.prototype,{
    showModal:{configurable:true,value:function(this:HTMLDialogElement){this.open=true;}},
    close:{configurable:true,value:function(this:HTMLDialogElement){this.open=false;}},
  });
});
afterAll(()=>{
  if(needsDialog){Reflect.deleteProperty(HTMLDialogElement.prototype,"showModal");Reflect.deleteProperty(HTMLDialogElement.prototype,"close");}
});
afterEach(()=>vi.unstubAllGlobals());

it.each([true,false])("置顶、重命名、归档与恢复不丢失草稿，删除清理当前会话，跨店为 %s",async allShops=>{
  const shop="test-history",asOf="2026-12-07T16:00:00.000Z";
  const scope=allShops?{allScopeKey:"set-1"}:{shopId:shop};
  let record:HistoryDetail|undefined={id:"sid",kind:"diagnosis",status:"done",title:"午市交易对比",period:"week",asOf,updatedAt:asOf,
    turns:[{question:"两周午市分别有多少单？",answer:"示例门店本期有 20 单。",progress:[]}]};
  const methods:string[]=[];
  vi.stubGlobal("fetch",async (input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(input),location.href);
    expect(url.pathname).toBe(allShops?"/api/merchant/diagnosis/chat/history":"/api/merchant/shops/"+shop+"/diagnosis/chat/history");
    expect(url.searchParams.get("scopeKey")).toBe(allShops?"set-1":null);
    if(init?.method==="DELETE"){
      expect(url.searchParams.get("sessionId")).toBe("sid");methods.push("delete");record=undefined;
      return Response.json({ok:true});
    }
    if(init?.method==="PATCH"&&record){
      const {action,sessionId,title}=JSON.parse(String(init.body));expect(sessionId).toBe("sid");methods.push(action);
      if(action==="pin")record.pinnedAt=asOf;
      if(action==="rename")record.title=title;
      if(action==="archive"){record.archivedAt=asOf;delete record.pinnedAt;}
      if(action==="restore")delete record.archivedAt;
      return Response.json({session:record});
    }
    if(url.searchParams.has("sessionId"))return Response.json({session:record},{status:record?200:404});
    return Response.json({sessions:record && Boolean(record.archivedAt)===(url.searchParams.get("archived")==="true")?[record]:[]});
  });
  history.replaceState({},"","/agents/operation-diagnosis?sessionId=sid");
  render(<DiagnosisChat {...scope} shopName={allShops?"所有门店":"示例门店"} enabled period="week" asOf={asOf} location={null}/>);
  await screen.findByText("示例门店本期有 20 单。");
  const input=screen.getByRole("textbox",{name:"想分析的经营问题"});
  fireEvent.change(input,{target:{value:"保留这一段草稿"}});
  const list=screen.getByRole("navigation",{name:allShops?"跨店会话":"本店会话"});
  async function action(name:string){
    fireEvent.click(await within(list).findByRole("button",{name:/管理会话/}));
    fireEvent.click(await screen.findByRole("menuitem",{name}));
  }
  await action("置顶");await within(list).findByText("已置顶");
  await action("重命名");fireEvent.change(screen.getByRole("textbox",{name:"会话名称"}),{target:{value:"午市订单复核"}});
  fireEvent.click(screen.getByRole("button",{name:"保存"}));
  await waitFor(()=>expect(screen.getAllByText("午市订单复核")).toHaveLength(2));
  await action("归档");await waitFor(()=>expect(within(list).queryByTitle("午市订单复核")).toBeNull());
  expect(input).toHaveValue("保留这一段草稿");
  fireEvent.click(within(list).getByRole("button",{name:"已归档"}));
  await action("恢复到会话列表");
  await waitFor(()=>expect(within(list).queryByTitle("午市订单复核")).toBeNull());
  fireEvent.click(within(list).getByRole("button",{name:"返回会话列表"}));await within(list).findByTitle("午市订单复核");
  await action("删除");fireEvent.click(screen.getByRole("button",{name:"取消"}));
  expect(methods).not.toContain("delete");
  const attachment="b1:composer:v2:"+(allShops?"all:set-1":shop)+":sid:message:file";
  sessionStorage.setItem(attachment,"示例附件");
  const before=Date.now();
  await action("删除");fireEvent.click(screen.getByRole("button",{name:"删除会话"}));
  await waitFor(()=>expect(location.search).not.toContain("sessionId="));
  expect(Date.parse(new URL(location.href).searchParams.get("asOf")!)).toBeGreaterThanOrEqual(before);
  expect(screen.queryByText("示例门店本期有 20 单。")).toBeNull();
  expect(sessionStorage.getItem(attachment)).toBeNull();
  expect(methods).toEqual(["pin","rename","archive","restore","delete"]);
});
