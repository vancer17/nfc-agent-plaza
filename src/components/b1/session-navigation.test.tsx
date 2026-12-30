/** 通过工作台会话入口，核对管理请求、正文草稿和标题在同一次操作中保持一致。 */
import { afterEach, beforeAll, afterAll, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

it("刷新后跟进生成中的标题，用户改名优先于迟到的标题",
  /** 页面恢复已完成的首轮，延迟返回的旧目录不能覆盖用户确认的新名称。 */
  async (): Promise<void> => {
    const asOf = "2026-12-07T16:00:00.000Z";
    const record: HistoryDetail = { id: "waiting", kind: "diagnosis", status: "done", title: "上周收入怎么样？",
      titlePending: true, period: "week", asOf, updatedAt: asOf, turns: [
        { question: "上周收入怎么样？", answer: "上周收入已核对。", progress: [] },
      ] };
    const inflight = Promise.withResolvers<Response>();
    let lists = 0, details = 0, titles: string | null = null;
    vi.stubGlobal("fetch",
      /** 目录第二次读取时故意延迟，此时仍允许普通的会话管理操作。 */
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input), location.href);
        if (!url.pathname.endsWith("/chat/history")) throw new Error("恢复会话无需调用其他接口");
        if (init?.method === "PATCH") {
          const { title } = JSON.parse(String(init.body));
          return Response.json({ session: { ...record, title, titlePending: false } });
        }
        if (url.searchParams.has("sessionId")) {
          details++;
          return Response.json({ session: record });
        }
        titles = url.searchParams.get("titles");
        return ++lists === 1 ? Response.json({ sessions: [record] }) : inflight.promise;
      },
    );
    history.replaceState({}, "", "/agents/operation-diagnosis?sessionId=waiting");
    render(<DiagnosisChat shopId="waiting" shopName="测试门店" enabled period="week" asOf={asOf} location={null}/>);
    await screen.findByText("上周收入已核对。");
    await waitFor(
      /** 确认页面主动跟进了尚未完成的标题。 */
      (): void => { expect(lists).toBe(2); }, { timeout: 3000 },
    );
    expect(titles).toBe(record.id);
    fireEvent.click(screen.getByRole("button", { name: /管理会话/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    fireEvent.change(screen.getByRole("textbox", { name: "会话名称" }), { target: { value: "我要保留的标题" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByTitle("我要保留的标题");
    await act(
      /** 异步返回另一个名称，即使底层传输忽略了取消信号也不能写回。 */
      async (): Promise<void> => {
        inflight.resolve(Response.json({ sessions: [{ ...record, title: "上周收入复盘", titlePending: false }] }));
      },
    );
    expect(screen.getAllByText("我要保留的标题")).toHaveLength(2);
    expect(screen.queryByText("上周收入复盘")).toBeNull();
    expect(details).toBe(1);
  },
);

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
