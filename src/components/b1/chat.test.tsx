/** 覆盖正常浏览器对话入口的原生澄清、续聊、错误和清除会话，使用可控的 SSE 响应。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DiagnosisChat } from "./chat";
import {SpaceContext,type SpaceRequest} from "./space-context";
import type { HistoryDetail } from "@/domain/b1/history";
import type { DiagnosisEvent } from "./chat-stream";

const fetchMock = vi.fn<typeof fetch>();
const props = { shopId: "test-store", shopName: "问答验收店", period: "week" as const, asOf: "2026-12-08T04:00:00.000Z", location: null, enabled: true };
function response(...events: DiagnosisEvent[]) {
  const bytes = new TextEncoder().encode(events.map((event,i) => "id: "+(event.sequence??i+1)+"\r\ndata: " + JSON.stringify(event) + "\r\n\r\n").join(""));
  return new Response(new ReadableStream({start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset,offset + 7));
    controller.close();
  }}), { headers: {"Content-Type": "text/event-stream","X-Test-Session":events.find(e=>e.type==="session")?.sessionId??"s"} });
}
const continuation=vi.fn<(after:number)=>Response>();
const histories=new Map<string,HistoryDetail>();
beforeEach(() => {
  sessionStorage.clear();histories.clear();window.history.replaceState({},"","/agents/operation-diagnosis");
  const streams=new Map<string,Response>();
  continuation.mockReset();
  vi.stubGlobal("fetch",async (input:RequestInfo | URL,options?:RequestInit)=>{
    const url=new URL(String(input),window.location.href);
    if(url.pathname.endsWith("/chat/runs")&&options?.method==="POST"){
      const stream=await fetchMock(input,options);
      if(!stream.ok)return stream;
      const runId="run-"+(streams.size+1);
      streams.set(runId,stream);
      return Response.json({runId,sessionId:stream.headers.get("X-Test-Session")??"s",
        requestId:new Headers(options.headers).get("X-B1-Request-Id"),status:"accepted"},{status:202});
    }
    if(url.pathname.endsWith("/events")){
      const after=Number(url.searchParams.get("after"));
      if(after)return continuation(after);
      return streams.get(url.pathname.split("/").at(-2)!)!;
    }
    if(url.pathname.includes("/diagnosis/") && !url.pathname.endsWith("/chat/history")){
      if(url.searchParams.get("view")==="turn-media")return Response.json({captured:true,links:[{path:"data/processed/stock.csv",
          item:{id:"fixture",kind:"process",mime:"text/csv",title:"入库明细",url:"/workspace?id=fixture&sessionId=versioned&format=preview"}}],gaps:[]});
      if(url.pathname.includes("/media")||url.pathname.includes("/workspace"))return Response.json({files:[],items:[]});
      return fetchMock(input,options);
    }
    const id=url.searchParams.get("sessionId");
    if(!id)return Response.json({sessions:[...histories.values()]});
    if(histories.has(id))return Response.json({session:histories.get(id)});
    // 复用原 SSE 用例的可见记录，模拟服务端已核验归属后的恢复响应。
    const saved=JSON.parse(sessionStorage.getItem("b1:chat:v1:"+props.shopId+":week")||"null");
    if(saved?.sessionId!==id)return Response.json({}, {status:404});
    return Response.json({session:{id,title:saved.turns[0].question,period:"week",asOf:saved.asOf,updatedAt:saved.asOf,
      kind:"diagnosis",status:saved.turns.at(-1)?.clarification?"waiting":"done",turns:saved.turns}});
  });
});
afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset(); });

it("回答原生多问题后接续同一门店会话，最终 Markdown 表格与历史可恢复",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-1"},
    {type:"progress",text:"已读取门店经营数据"}, {type:"clarification",text:"请补充观察范围。",
      questions:["哪个时段？","是否有进店人数记录？"], choices:[["午市","晚市"],[]]}));
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-1"},
    {type:"delta",text:"正在整理"}, {type:"done",text:"| 时段 | 观察 |\n|---|---|\n| 午市 | 客流记录缺失 |"}));
  const page = render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  await screen.findByRole("textbox",{name:"哪个时段？"});
  fireEvent.click(screen.getByRole("button",{name:"午市"}));
  fireEvent.change(screen.getByRole("textbox",{name:"是否有进店人数记录？"}),{target:{value:"暂不清楚"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  expect(await screen.findByRole("table")).toHaveTextContent("午市");
  const bubbles=screen.getAllByLabelText("店主消息");
  expect(bubbles.at(-1)).toHaveTextContent("午市");
  expect(bubbles.at(-1)).not.toHaveTextContent("哪个时段");
  expect(screen.getByText("是否有进店人数记录？")).toBeVisible();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
    sessionId:"session-1",period:"week",asOf:props.asOf,answers:["午市","暂不清楚"]});
  page.unmount();
  render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("table")).toHaveTextContent("客流记录缺失");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("中途断流从游标接回同一轮，不重发问题，禁用试点的门店没有提交入口",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-2"}, {type:"delta",text:"部分文字"}));
  continuation.mockImplementationOnce(()=>response(
    {type:"delta",text:"部分文字",sequence:2},
    {type:"done",text:"跨断线完整结果",sequence:3}));
  const page=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  expect(await screen.findByText("跨断线完整结果")).toBeVisible();
  expect(continuation).toHaveBeenCalledWith(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
  page.unmount();
  history.replaceState({},"","/agents/operation-diagnosis?shop=another-store");
  render(<DiagnosisChat {...props} shopId="another-store" enabled={false}/>);
  expect(await screen.findByRole("textbox")).toBeDisabled();
  expect(screen.queryByText("部分文字")).toBeNull();
});

it("未开通诊断时保留会话和新建草稿，不上传、不发问、不自动重连",async()=>{
  const key="b1:run:v1:"+props.shopId+":new:existing";
  sessionStorage.setItem(key,JSON.stringify({requestId:"prior",payload:'{"message":"历史草稿"}'}));
  history.replaceState({},"","?draft=existing");
  const open=vi.fn(),register=vi.fn(),evidence=vi.fn();
  const app=render(<SpaceContext.Provider value={{open,register}}>
    <DiagnosisChat {...props} enabled={false} onOpenEvidence={evidence}/>
  </SpaceContext.Provider>);
  expect(await screen.findByRole("heading",{name:"想了解门店的哪些经营情况？"})).toBeVisible();
  const input=screen.getByRole("textbox",{name:"想分析的经营问题"});
  expect(input).toBeDisabled();
  expect(screen.getByRole("button",{name:"发送经营问题"})).toBeDisabled();
  expect(screen.getByRole("button",{name:"添加文件"})).toBeDisabled();
  expect(app.container.querySelector('input[type="file"]')).toBeNull();
  fireEvent.keyDown(input,{key:"Enter"});
  fireEvent.paste(input,{clipboardData:{files:[new File(["a"],"a.txt")]}});
  fireEvent.click(screen.getByRole("button",{name:"查看经营依据"}));
  expect(evidence).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button",{name:"新建诊断"}));
  expect(new URL(location.href).searchParams.get("draft")).not.toBe("existing");
  expect(sessionStorage.getItem(key)).toContain("历史草稿");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
});

it("无模型时仍按授权恢复历史，直接查看客流不覆盖前一次会话和统计时段",async()=>{
  const id="prior",key="b1:last-session:v2:"+props.shopId;
  histories.set(id,{id,kind:"diagnosis",status:"done",title:"午市",period:"lastWeek",asOf:props.asOf,updatedAt:props.asOf,
    turns:[{question:"午市",answer:"上周有交易",progress:[]}]});
  sessionStorage.setItem(key,id);
  history.replaceState({},"","?period=week#b1-traffic");
  const changed=vi.fn();
  const page=render(<DiagnosisChat {...props} enabled={false} onActiveSessionChange={changed}/>);
  expect(await screen.findByRole("textbox")).toBeDisabled();
  expect(location.hash).toBe("#b1-traffic");
  expect(new URL(location.href).searchParams.get("period")).toBe("week");
  expect(sessionStorage.getItem(key)).toBe(id);
  expect(changed).not.toHaveBeenCalled();
  page.unmount();
  history.replaceState({},"","/agents/operation-diagnosis");
  render(<DiagnosisChat {...props} enabled={false}/>);
  await screen.findByText("上周有交易");
  expect(screen.getByRole("textbox")).toBeDisabled();
  expect(new URL(location.href).searchParams.get("sessionId")).toBe(id);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("首次提问已受理但模型不可用，草稿跟随会话，刷新后可编辑重发",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"retry-run"},
    {type:"error",text:"诊断服务暂时不可用，请稍后重试。"}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"retry-run"},{type:"done",text:"已恢复。"}));
  const page=render(<DiagnosisChat {...props}/>);
  fireEvent.change(await screen.findByRole("textbox"),{target:{value:"本周客流"}});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await screen.findByText("诊断服务暂时不可用，请稍后重试。");
  expect(screen.getByRole("textbox")).toHaveValue("本周客流");
  page.unmount();
  render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("textbox")).toHaveValue("本周客流");
  expect(fetchMock).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole("textbox"),{target:{value:"本周客流怎么样？"}});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await screen.findByText("已恢复。");
  expect(screen.getByRole("textbox")).toHaveValue("");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({sessionId:"retry-run",message:"本周客流怎么样？"});
});

it("推荐问题被拒绝后回填输入区，服务端确认未受理前不重复提问",async()=>{
  fetchMock.mockResolvedValueOnce(Response.json({error:"暂不可用"},{status:503}))
    .mockResolvedValueOnce(Response.json({run:null}));
  render(<DiagnosisChat {...props}/>);
  const prompt="顾客更愿意在哪些区域停留？";
  fireEvent.click(await screen.findByRole("button",{name:prompt}));
  await screen.findByText("诊断服务暂时不可用，请稍后重试。");
  expect(screen.getByRole("textbox")).toHaveValue(prompt);
  expect(fetchMock.mock.calls.map(([,options])=>options?.method||"GET")).toEqual(["POST","GET"]);
});

it("返回带经营依据锚点的历史时保留该面板，恢复指定时段",async()=>{
  const id="prior",changed=vi.fn(),select=vi.fn();
  histories.set(id,{id,kind:"diagnosis",status:"done",title:"午市",period:"lastWeek",asOf:props.asOf,updatedAt:props.asOf,
    turns:[{question:"午市",answer:"上周有交易",progress:[]}]});
  history.replaceState({},"","?draft=start");
  render(<DiagnosisChat {...props} onActiveSessionChange={changed} onSelectWindow={select}/>);
  await screen.findByRole("textbox");
  history.replaceState({},"","?shop="+props.shopId+"&sessionId="+id+"#b1-traffic");
  fireEvent(window,new PopStateEvent("popstate"));
  await screen.findByText("上周有交易");
  expect(changed).not.toHaveBeenCalled();
  expect(select).toHaveBeenLastCalledWith("lastWeek",props.asOf);
  expect(location.hash).toBe("#b1-traffic");
});

it("原生复选保留选项与自填答案，旧会话文件链接保持原位置",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"native-3"},
    {type:"clarification",text:"请补充观察。",questions:["哪些时段？","还有其他情况吗？"],
      choices:[["午市","晚市"],[]],multiSelect:[true,false]}));
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"native-3"},
    {type:"done",text:"[下载明细](#artifact:data/processed/%E9%97%A8%E5%BA%97.csv) · [结果](#artifact:result.yaml) · [无效引用](#artifact:../config)"}));
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  fireEvent.click(await screen.findByRole("checkbox",{name:"午市"}));
  fireEvent.click(screen.getByRole("checkbox",{name:"晚市"}));
  fireEvent.change(screen.getByRole("textbox",{name:"哪些时段？"}),{target:{value:"周末更明显"}});
  fireEvent.change(screen.getByRole("textbox",{name:"还有其他情况吗？"}),{target:{value:"附近施工"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  await waitFor(()=>expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toBeVisible());
  expect(screen.queryByText("历史附件")).toBeNull();
  expect(screen.getByText("结果")).toBeVisible();
  const csv=new URL(screen.getByRole("link",{name:"下载明细"}).getAttribute("href")!, "http://example.test");
  expect(Object.fromEntries(csv.searchParams)).toEqual({sessionId:"native-3",path:"data/processed/门店.csv"});
  expect(screen.getByText("无效引用")).toBeVisible();
  expect(screen.queryByRole("link",{name:"无效引用"})).toBeNull();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
    answers:["周末更明显","附近施工"],selections:[["午市","晚市"],[]]});
});

it("生成、归档和完成期间仅折叠公开进度，正文保持可见，归档提示独立于正文",async()=>{
  let stream!:ReadableStreamDefaultController<Uint8Array>;
  const frame=(event:DiagnosisEvent)=>stream.enqueue(new TextEncoder().encode("data: "+JSON.stringify(event)+"\n\n"));
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({start(controller){stream=controller;}})))
    .mockResolvedValueOnce(Response.json({report:null}));
  const {container}=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  await act(async()=>{
    frame({type:"session",sessionId:"s"});
    frame({type:"progress",text:"核对两期已支付订单"});
    frame({type:"delta",text:"我将检查两期订单覆盖。"});
  });
  expect(screen.getByText("核对两期已支付订单").closest("details")).toHaveAttribute("open");
  expect(screen.getAllByText("核对两期已支付订单")).toHaveLength(1);
  const draft=screen.getByText("我将检查两期订单覆盖。");
  expect(draft.closest("details")).toBeNull();
  fireEvent.click(screen.getByText("正在分析"));
  expect(draft).toBeVisible();
  const archiveWarning="部分附件归档失败，请查看「本次引用资料」。";
  await act(async()=>{
    frame({type:"progress",text:"整理诊断",clearDraft:true});
    frame({type:"delta",text:"11-23~11-29"});
  });
  expect(screen.queryByText("我将检查两期订单覆盖。")).toBeNull();
  const body=screen.getByText("11-23~11-29").parentElement;
  await act(async()=>{
    frame({type:"answer",turnId:"t",text:"11-23~11-29 与 11-30~12-06。~~已作废~~",archiveWarning});
  });
  expect(screen.getByText("正在归档文件")).toBeVisible();
  expect(body).toHaveTextContent("11-23~11-29 与 11-30~12-06。已作废");
  expect(body).not.toHaveTextContent(archiveWarning);
  expect(screen.getByText(archiveWarning)).toHaveAttribute("role","status");
  await act(async()=>{
    frame({type:"done",text:""});
    stream.close();
  });
  expect(screen.getByText("核对两期已支付订单").closest("details")).not.toHaveAttribute("open");
  expect(body).toBeVisible();
  expect(screen.getByText(archiveWarning)).toBeVisible();
  expect(container.querySelectorAll("del")).toHaveLength(1);
  expect(container.querySelector("del")).toHaveTextContent("已作废");
});
it("连续工具执行合并为默认折叠组，阶段状态独立保留",async()=>{
  let stream!:ReadableStreamDefaultController<Uint8Array>;
  const frame=(event:DiagnosisEvent)=>stream.enqueue(new TextEncoder().encode("data: "+JSON.stringify(event)+"\n\n"));
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({start(controller){stream=controller;}})));
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  await act(async()=>{
    frame({type:"session",sessionId:"grouped"});
    frame({type:"progress",kind:"stage",text:"经营诊断已开始"});
    frame({type:"progress",kind:"tool",tool:"execute_sql",text:"正在查询门店数据"});
    frame({type:"progress",kind:"tool",tool:"Bash",text:"正在核对分析结果"});
    frame({type:"progress",kind:"tool",tool:"execute_sql",text:"正在查询门店数据"});
    frame({type:"progress",kind:"stage",text:"正在整理经营报告"});
    frame({type:"progress",kind:"tool",tool:"Write",text:"正在整理经营报告"});
  });
  expect(screen.getByText("经营诊断已开始")).toBeVisible();
  const first=screen.getByText("已执行 3 个分析步骤").closest("details")!;
  expect(first).not.toHaveAttribute("open");
  expect(first).toHaveTextContent("正在查询门店数据");
  expect(first).toHaveTextContent("正在核对分析结果");
  const active=screen.getByText("正在执行 1 个分析步骤").closest("details")!;
  expect(active).not.toHaveAttribute("open");
  await act(async()=>{
    frame({type:"done",text:"完整结论"});
    stream.close();
  });
  expect(screen.getByText("分析过程").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByText("已执行 3 个分析步骤").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByText("已执行 1 个分析步骤").closest("details")).not.toHaveAttribute("open");
});
it("自然语言补数恢复原值，按原生追问继续分析",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-3"},
    {type:"clarification",questionId:"call-1",text:"还需要同口径的预约数。",questions:["你能提供哪项？"],choices:[["预约","取消"]]}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"session-3"},{type:"done",text:"预约从 8 笔变成 0 笔。"}));
  const first=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  fireEvent.click(await screen.findByRole("button",{name:"预约"}));
  fireEvent.change(screen.getByRole("textbox",{name:"你能提供哪项？"}),{target:{value:"上期 8 笔，本期 0 笔，仅限周末"}});
  expect(screen.queryByRole("button",{name:"补充经营数据"})).toBeNull();
  first.unmount();render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("textbox",{name:"你能提供哪项？"})).toHaveValue("上期 8 笔，本期 0 笔，仅限周末");
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));await screen.findByText("预约从 8 笔变成 0 笔。");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({clarificationId:"call-1",answers:["上期 8 笔，本期 0 笔，仅限周末"],selections:[["预约"]]});
});
it("网络拒绝保留待答资料，用户可明确跳过同一个追问",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"retry"},{type:"clarification",questionId:"c2",text:"请提供同期数据。",questions:["有订单吗？"]}))
    .mockResolvedValueOnce(Response.json({error:"待答问题正在就绪"},{status:409}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"retry"},{type:"done",text:"本次没有取得可比订单。"}));
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  fireEvent.change(await screen.findByRole("textbox",{name:"有订单吗？"}),{target:{value:"约 18 单"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  await screen.findByText("待答问题正在就绪");
  expect(screen.getByRole("textbox",{name:"有订单吗？"})).toHaveValue("约 18 单");
  fireEvent.click(screen.getByRole("button",{name:"本次跳过"}));
  await screen.findByText("本次没有取得可比订单。");
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({skip:true,clarificationId:"c2",sessionId:"retry"});
  const last=screen.getAllByLabelText("店主消息").at(-1)!;
  expect(within(last).getByText(/本次跳过/)).toBeVisible();
  expect(last).not.toHaveTextContent("有订单吗");
});
it("多文件引用随追问恢复，发送时保留真实问题和资料 ID",async()=>{
  const open=vi.fn<(request:SpaceRequest)=>void>();
  const app=<SpaceContext.Provider value={{open,register:()=>()=>{}}}><DiagnosisChat {...props}/></SpaceContext.Provider>;
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"files"},{type:"clarification",questionId:"c3",text:"有预约表吗？",questions:["有预约表吗？"]}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"files"},{type:"done",text:"已对照两份资料。"}));
  const first=render(app);fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  await screen.findByRole("textbox",{name:"有预约表吗？"});fireEvent.click(screen.getByRole("button",{name:"添加文件"}));
  expect(open.mock.calls[0][0]).toMatchObject({mode:"pick",sessionId:"files"});
  act(()=>open.mock.calls[0][0].onChoose!([{id:"a",title:"预约.csv"},{id:"b",title:"变更说明.md"}]));
  first.unmount();render(app);
  expect(await screen.findByText("预约.csv")).toBeVisible();expect(screen.getByText("变更说明.md")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox",{name:"有预约表吗？"}),{target:{value:"两份都有，请一起看"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));await screen.findByText("已对照两份资料。");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({message:"两份都有，请一起看",clarificationId:"c3",workspaceFileIds:["a","b"],sessionId:"files"});
});
it.each([false,true])("跳过补充后长回答及历史默认完整可见，跨门店=%s",async all=>{
  const app=all?<DiagnosisChat allScopeKey="owner-set-1" shopName="所有门店" enabled period="week" asOf={props.asOf} location={null}/>:<DiagnosisChat {...props}/>;
  const title="近期经营核查：目前可读取的记录只有片段式的店内画面观测";
  const evidence="可核对的记录来自匿名入口访问。".repeat(26);
  const finalText="**"+title+"**\n\n### 记录覆盖\n\n"+evidence+"\n\n| 时段 | 覆盖 |\n| --- | --- |\n| 周末 | 暂缺 |\n\n- 建议核对同口径记录。";
  const archiveWarning=all?undefined:"部分附件归档失败，请查看「本次引用资料」。";
  const prompt=all?"各店本周经营表现如何？":"最近的经营情况怎么样？";
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"skip-long"},{type:"clarification",questionId:"q",text:"有两期客流吗？",questions:["有两期客流吗？"]}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"skip-long"},{type:"progress",text:"查阅资料"},{type:"done",text:finalText,archiveWarning}));
  async function check(){
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByText("展开分析依据")).toBeNull();
    expect(screen.getByText(evidence)).toBeVisible();
    expect(screen.getByRole("table")).toHaveTextContent("周末暂缺");
    expect(screen.getByText("建议核对同口径记录。")).toBeVisible();
    expect(screen.getByText("查阅资料").closest("details")).not.toHaveAttribute("open");
    if(archiveWarning)expect(screen.getByText(archiveWarning)).toHaveAttribute("role","status");
  }
  const first=render(app);
  fireEvent.click(await screen.findByRole("button",{name:prompt}));
  fireEvent.click(await screen.findByRole("button",{name:"本次跳过"}));
  await check();
  first.unmount();
  sessionStorage.clear();
  histories.set("skip-long",{id:"skip-long",title:prompt,period:"week",asOf:props.asOf,updatedAt:props.asOf,kind:"diagnosis",status:"done",
    turns:[{question:"本次跳过，按已有资料继续。",answer:finalText,progress:["查阅资料"],skipped:true,archiveWarning}]});
  render(app);
  await check();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([undefined,"可确认两期客流记录均不完整。"])("真实中断保留部分回答并独立显示错误，服务端快照=%s",async partialText=>{
  const draft="可确认两期客流",error="本次回答中断，请重试。";
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"partial"},{type:"delta",text:draft},{type:"error",text:error,partialText}));
  const first=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  expect(await screen.findByRole("alert")).toHaveTextContent(error);
  expect(screen.getByText(partialText??draft)).toBeVisible();
  first.unmount();
  render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("alert")).toHaveTextContent(error);
  expect(screen.getByText(partialText??draft)).toBeVisible();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("从历史打开原会话，跨周期切换不取消追问，切换与刷新均保留独立的草稿",async()=>{
  const prior={id:"session-a",title:"上周堂食变化",period:"lastWeek",asOf:props.asOf,updatedAt:props.asOf,
    kind:"diagnosis",status:"waiting",turns:[{question:"上周堂食变化",answer:"请提供客流。",progress:[],
      clarification:{id:"pending-a",questions:["两期客流是多少？"]}}]} as const;
  const other={id:"session-b",title:"这周销售额",period:"week",asOf:props.asOf,updatedAt:props.asOf,
    kind:"diagnosis",status:"done",turns:[{question:"这周销售额",answer:"店主填报 800 元。",progress:[]}]} as const;
  histories.set(prior.id,JSON.parse(JSON.stringify(prior)));histories.set(other.id,JSON.parse(JSON.stringify(other)));
  window.history.replaceState({},"","?sessionId=session-a");
  const change=vi.fn();
  const page=render(<DiagnosisChat {...props} onSelectWindow={change}/>);
  fireEvent.change(await screen.findByRole("textbox",{name:"两期客流是多少？"}),{target:{value:"上期 480 人"}});
  fireEvent.click(screen.getByTitle("这周销售额"));
  expect(await screen.findByText("店主填报 800 元。")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox",{name:"想分析的经营问题"}),{target:{value:"这周的草稿"}});
  fireEvent.click(screen.getByTitle("上周堂食变化"));
  expect(await screen.findByRole("textbox",{name:"两期客流是多少？"})).toHaveValue("上期 480 人");
  expect(change).toHaveBeenLastCalledWith("lastWeek",props.asOf);
  expect(new URL(location.href).searchParams.get("sessionId")).toBe("session-a");
  const before=Date.now();
  fireEvent.click(screen.getByRole("button",{name:"新建诊断"}));
  const fresh=new URL(location.href).searchParams;
  expect(fresh.get("period")).toBe("week");
  expect(Date.parse(fresh.get("asOf")!)).toBeGreaterThanOrEqual(before);
  expect(change).toHaveBeenLastCalledWith("week",fresh.get("asOf"));
  expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toHaveValue("");
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle("这周销售额")); await screen.findByText("店主填报 800 元。");
  page.unmount();render(<DiagnosisChat {...props}/>);
  await screen.findByText("店主填报 800 元。");
  expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toHaveValue("这周的草稿");
});

it("新会话管理与选择资料共用草稿 UUID，移除附件不会更改可见范围",async()=>{
  const open=vi.fn<(request:SpaceRequest)=>void>();fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"new"},{type:"done",text:"已查阅预约表。"}));
  render(<SpaceContext.Provider value={{open,register:()=>()=>{}}}><DiagnosisChat {...props}/></SpaceContext.Provider>);
  await screen.findByRole("textbox",{name:"想分析的经营问题"});fireEvent.click(screen.getByRole("button",{name:"资料空间"}));fireEvent.click(screen.getByRole("button",{name:"添加文件"}));
  expect(open.mock.calls[0][0].draftId).toEqual(open.mock.calls[1][0].draftId);
  act(()=>open.mock.calls[1][0].onChoose!([{id:"a",title:"预约.csv"},{id:"b",title:"退款.csv"}]));
  fireEvent.click(screen.getByRole("button",{name:"移除 退款.csv"}));
  fireEvent.change(screen.getByRole("textbox",{name:"想分析的经营问题"}),{target:{value:"分析周末预约"}});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));await screen.findByText("已查阅预约表。");
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({message:"分析周末预约",draftId:open.mock.calls[0][0].draftId,workspaceFileIds:["a"]});
});

it("有轮次的正文资料链接按版本读取，内部计划不外露",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"versioned"},{type:"done",turnId:"real-turn",text:"参考[入库明细](#artifact:data/processed/stock.csv) 和[内部计划](#artifact:plan.yaml)。"}))
    .mockResolvedValue(Response.json({report:null}));
  render(<DiagnosisChat {...props}/>);fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  const link=await screen.findByRole("link",{name:"入库明细"});
  const url=new URL(link.getAttribute("href")!,"http://example.test");
  expect(Object.fromEntries(url.searchParams)).toEqual({id:"fixture",sessionId:"versioned",format:"preview"});
  expect(screen.queryByRole("link",{name:"内部计划"})).toBeNull();
});


it("后台退回仍有效的追问时原答复可编辑并再次提交",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"retry-accepted"},
    {type:"clarification",questionId:"count",text:"请补数字",questions:["复核的订单数？"]}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"retry-accepted"},
      {type:"error",text:"需要重新核对这份资料。",retryClarificationId:"count"}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"retry-accepted"},{type:"done",text:"复核完毕。"}));
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近的经营情况怎么样？"}));
  fireEvent.change(await screen.findByRole("textbox",{name:"复核的订单数？"}),{target:{value:"复核了三笔"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  await screen.findByText("需要重新核对这份资料。");
  expect(await screen.findByRole("textbox",{name:"复核的订单数？"})).toHaveValue("复核了三笔");
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  expect(await screen.findByText("复核完毕。")).toBeVisible();
});

it("恢复带附件的三条消息时仅为真实文字保留气泡，兼容旧版纯附件占位",async()=>{
  const question="请查看本次所附资料。", id="attachments-only";
  const base={question,answer:"已查看",progress:[],workspaceFileIds:["input"]};
  histories.set(id,{id,title:"附件消息",period:"week",asOf:props.asOf,updatedAt:props.asOf,kind:"diagnosis",status:"done",
    turns:[{...base,attachmentsOnly:true},{...base},{...base,attachmentsOnly:false}]});
  window.history.replaceState({},"","?sessionId="+id);
  render(<DiagnosisChat {...props}/>);
  const messages=await screen.findAllByLabelText("店主消息");
  expect(messages).toHaveLength(3);
  expect(within(messages[0]).queryByText(question)).toBeNull();
  expect(within(messages[1]).queryByText(question)).toBeNull();
  const attached=within(messages[2]).getByRole("group",{name:"本条消息的附件"});
  expect(attached.compareDocumentPosition(within(messages[2]).getByText(question))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([true,false])("跨店追问只提交文字，跳过为 %s，流式事件和本地续读保留同一范围",async skip=>{
  const requests:string[]=[];
  const fetchBefore=globalThis.fetch;
  vi.stubGlobal("fetch",(input:RequestInfo|URL,init?:RequestInit)=>{
    requests.push(String(input));
    return fetchBefore(input,init);
  });
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"group-7"},
    {type:"clarification",text:"请补充情况。",questionId:"question-1",questions:["具体分析什么？"],choices:[["评价","客流"]]}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"group-7"},
      {type:"done",text:"[各店记录](#b1-data)",turnId:"turn-2"}));
  const {container}=render(<DiagnosisChat allScopeKey="owner-set-1" shopName="所有门店"
    enabled period="week" asOf={props.asOf} location={null}/>);
  const prompt="各店客流有哪些变化？";
  fireEvent.click(await screen.findByRole("button",{name:prompt}));
  const input=await screen.findByRole("textbox",{name:"具体分析什么？"});
  expect(container.querySelector('input[type="file"]')).toBeNull();
  fireEvent.paste(input,{clipboardData:{files:[new File(["case"],"case.txt")]}});
  fireEvent.click(screen.getByRole("button",{name:"客流"}));
  fireEvent.click(screen.getByRole("button",{name:skip?"本次跳过":"提交补充信息"}));
  expect(await screen.findByRole("link",{name:"各店记录"})).toHaveAttribute("href","#b1-data");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({message:prompt,period:"week",asOf:props.asOf});
  const followUp=JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
  expect(followUp).toEqual({sessionId:"group-7",period:"week",asOf:props.asOf,clarificationId:"question-1",
    ...(skip?{skip:true,message:"本次跳过，按已有资料继续。"}:{message:"客流",answers:["客流"],selections:[["客流"]]})});
  for(const request of requests){
    const url=new URL(request,location.href);
    expect(url.pathname).toMatch(/^\/api\/merchant\/diagnosis\/chat\/(history|runs(\/run-\d+\/events)?)$/);
    expect(url.searchParams.get("scopeKey")).toBe("owner-set-1");
    if(url.pathname.endsWith("/events"))expect(url.searchParams.get("after")).toBe("0");
  }
  const params=new URL(location.href).searchParams;
  expect(params.get("sessionId")).toBe("group-7");
  expect(params.get("scope")).toBe("all");
  expect(params.has("shop")).toBe(false);
  expect(sessionStorage.getItem("b1:last-session:v2:all:owner-set-1")).toBe("group-7");
});
