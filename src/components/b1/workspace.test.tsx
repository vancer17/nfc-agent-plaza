/** 聊天与核查按需进入，未开通对话的门店也保留会话布局。 */
import {afterAll,afterEach,beforeAll,beforeEach,expect,it,vi} from "vitest";
import {fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {diagnosisWindows} from "@/domain/b1/evidence";
import type {HistoryDetail} from "@/domain/b1/history";
import {B1Workspace} from "./workspace";

const push=vi.fn();
vi.mock("next/navigation",()=>({useRouter:()=>({push})}));
const shop={id:"store",name:"东街店",address:""};
const other={id:"second",name:"西街店",address:""};
const asOf="2026-12-09T05:22:12.476Z";
const props={shop,shops:[shop],period:"week" as const,initialAsOf:asOf,chatEnabled:false};
const all={allScopeKey:"owner-set-1",shops:[shop,other],period:"week" as const,initialAsOf:asOf,chatEnabled:true};
const page="/agents/operation-diagnosis";
const requests:URL[]=[];
const chat:URL[]=[];
let record:HistoryDetail|undefined;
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
beforeEach(
  /** 只提供本例使用的会话、草稿和经营依据。 */
  (): void => {
  sessionStorage.clear();record=undefined;
  history.replaceState({},"",page);
  push.mockReset();
  requests.length=0;chat.length=0;
  vi.stubGlobal("ResizeObserver",class {observe(){} disconnect(){}});
  vi.stubGlobal("fetch",
    /** 返回经营者已获授权的业务历史和本期门店资料。 */
    async (input: string): Promise<Response> => {
    const url=new URL(input,location.href);
    if(url.pathname.endsWith("/chat/history")){
      chat.push(url);
      if(url.searchParams.has("sessionId"))return Response.json({session:record},{status:record?200:404});
      return Response.json({sessions:record&&!!record.archivedAt===url.searchParams.has("archived")?[record]:[]});
    }
    if(url.pathname.endsWith("/workspace"))return Response.json({items:[]});
    requests.push(url);
    const period=url.searchParams.get("period")==="lastWeek"?"lastWeek":"week";
    const shopId=url.pathname.split("/").at(-2);
    return Response.json({inputs:{cash:null,staffing:null,location:null},tables:{cash:[],staffing:[]},
      evidence:{shopId,period,asOf,...diagnosisWindows(period,new Date(asOf)),facts:[],coverage:[],
        traffic:shopId===other.id?undefined:{status:"ready",windowSeconds:1200,series:[]}}});
  });
});
afterEach(()=>vi.unstubAllGlobals());

it("未开通模型时仍有会话列表、欢迎页和禁用输入栏，经营数据按需打开",async()=>{
  render(<B1Workspace {...props}/>);
  const welcome=await screen.findByRole("heading",{name:"想了解门店的哪些经营情况？"});
  expect(screen.getByRole("navigation",{name:"本店会话"})).toBeVisible();
  expect(screen.getByRole("button",{name:"新建诊断"})).toBeEnabled();
  expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toBeDisabled();
  expect(screen.queryByRole("button",{name:"分析报表"})).toBeNull();
  expect(screen.getByRole("combobox",{name:"门店范围"})).toHaveValue(shop.id);
  expect(screen.queryByText("数据来源")).toBeNull();
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByRole("button",{name:"查看经营依据"}));
  const panel=await screen.findByRole("dialog",{name:"经营依据"});
  await within(panel).findByText("数据来源");
  expect(panel).toHaveTextContent("2026/12/09 13:22");
  fireEvent.click(await within(panel).findByRole("button",{name:/门店客流/}));
  expect(location.hash).toBe("#b1-traffic");
  expect(within(panel).getByRole("heading",{name:"门店客流"})).toBeVisible();
  expect(panel).toHaveTextContent("2026/12/09 13:20");
  expect(panel).not.toHaveTextContent(".476");
  expect(requests).toHaveLength(1);
  expect(requests[0].searchParams.get("asOf")).toBe(asOf);
  fireEvent.click(screen.getByLabelText("关闭资料面板"));
  expect(location.hash).toBe("");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(welcome).toBeVisible();
});

it("多店切换保留门店维度，不从前一家门店携带周期和草稿",async()=>{
  render(<B1Workspace {...props} chatEnabled shops={[shop,other]} period="lastWeek"/>);
  await screen.findByRole("button",{name:"最近的经营情况怎么样？"});
  expect(screen.queryByText(/为什么生意不好|越来越少/)).toBeNull();
  fireEvent.change(screen.getByRole("combobox",{name:"门店范围"}),{target:{value:other.id}});
  expect(push).toHaveBeenCalledWith(page+"?shop=second");
  fireEvent.change(screen.getByRole("combobox",{name:"门店范围"}),{target:{value:""}});
  expect(push).toHaveBeenLastCalledWith(page+"?scope=all");
});

it.each([true,false])("资料空间内按需查看来源再返回，对话启用状态为 %s",async chatEnabled=>{
  render(<B1Workspace {...props} chatEnabled={chatEnabled}/>);
  await screen.findByRole("heading",{name:"想了解门店的哪些经营情况？"});
  expect(screen.queryByRole("button",{name:"分析报表"})).toBeNull();
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByRole("button",{name:"资料空间"}));
  fireEvent.click(await screen.findByRole("button",{name:"经营依据"}));
  await screen.findByText("数据来源");
  fireEvent.click(screen.getByLabelText("返回资料空间"));
  expect(screen.getByRole("dialog",{name:"资料空间"})).toBeVisible();
});

it("原有客流链接直达侧栏，保留旧日期和草稿，避免重复面板",async()=>{
  history.replaceState({},"",page+"?shop=store&period=lastWeek&asOf="+asOf+"&draft=prior#b1-traffic");
  render(<B1Workspace {...props} period="lastWeek"/>);
  await screen.findByRole("heading",{name:"门店客流"});
  expect(location.hash).toBe("#b1-traffic");
  expect(screen.getByRole("dialog",{name:"经营依据"})).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0].searchParams.get("period")).toBe("lastWeek");
  expect(requests[0].searchParams.get("asOf")).toBe(asOf);
  fireEvent.click(screen.getByRole("button",{name:"全部来源"}));
  expect(screen.getByText("数据来源")).toBeVisible();
  expect(location.hash).toBe("#b1-data");
  expect(new URL(location.href).searchParams.get("draft")).toBe("prior");
});

it("启用对话时旧链接在侧栏定位门店客流，关闭后清除锚点并保留草稿",async()=>{
  history.replaceState({},"",page+"?shop=store&draft=prior#b1-traffic");
  render(<B1Workspace {...props} chatEnabled/>);
  await screen.findByRole("heading",{name:"门店客流"});
  expect(screen.getByRole("dialog",{name:"经营依据"})).toBeVisible();
  fireEvent.click(screen.getByLabelText("关闭资料面板"));
  expect(location.hash).toBe("");
  expect(new URL(location.href).searchParams.get("draft")).toBe("prior");
});

it.each([true,false])("分析报表可单独使用，对话启用状态为 %s",async chatEnabled=>{
  render(<B1Workspace {...props} chatEnabled={chatEnabled} workbookEnabled/>);
  fireEvent.click(await screen.findByRole("button",{name:"分析报表"}));
  expect(await screen.findByRole("dialog",{name:"分析报表"})).toHaveTextContent("开始分析");
});

it.each([true,false])("即使模型关闭仍可恢复历史报表并新建诊断，已归档为 %s",async archived=>{
  record={id:"prior",kind:"workbook",title:"销售概况",period:"lastWeek",asOf,updatedAt:asOf,status:"done",
    archivedAt:archived?asOf:undefined,turns:[],workbook:{fileName:"周报.csv",question:"哪一天最多？",
      report:{summary:"周一最多",columns:["日期"],rows:[["周一"]],query:"SELECT day FROM data",partial:false,inputRows:7}}};
  sessionStorage.setItem("b1:last-session:v2:store","prior");
  render(<B1Workspace {...props}/>);
  await screen.findByText("周一最多");
  const list=await screen.findByRole("navigation",{name:"本店会话"});
  expect(await within(list).findByTitle("销售概况")).toBeVisible();
  expect(screen.queryByText(/查看实际查询|SELECT|发起新的单表查询/)).toBeNull();
  expect(new URL(location.href).searchParams.get("period")).toBe("lastWeek");
  fireEvent.click(screen.getByRole("button",{name:"新建诊断"}));
  await screen.findByRole("heading",{name:"想了解门店的哪些经营情况？"});
  expect(new URL(location.href).searchParams.has("sessionId")).toBe(false);
  expect(new URL(location.href).searchParams.get("period")).toBe("week");
  expect(requests).toHaveLength(0);
});

it("跨店工作台隔离会话、草稿与授权集合，切换后可恢复未发出的内容",async()=>{
  history.replaceState({},"",page+"?scope=all");
  const first=render(<B1Workspace {...all}/>);
  const input=await screen.findByRole("textbox",{name:"想分析的经营问题"});
  expect(screen.getByRole("navigation",{name:"跨店会话"})).toBeVisible();
  expect(screen.getByRole("combobox",{name:"门店范围"})).toHaveValue("");
  expect(screen.getByRole("button",{name:"各店本周经营表现如何？"})).toBeEnabled();
  expect(screen.queryByRole("button",{name:/添加文件|上传文件|拍摄门店现场|资料空间|分析报表/})).toBeNull();
  expect(first.container.querySelector('input[type="file"]')).toBeNull();
  expect(requests).toHaveLength(0);
  expect(chat[0].pathname).toBe("/api/merchant/diagnosis/chat/history");
  expect(chat[0].searchParams.get("scopeKey")).toBe(all.allScopeKey);
  fireEvent.change(input,{target:{value:"各店新会员数量对比"}});
  fireEvent.change(screen.getByRole("combobox",{name:"门店范围"}),{target:{value:shop.id}});
  expect(push).toHaveBeenLastCalledWith(page+"?shop=store");
  first.unmount();
  history.replaceState({},"",page+"?shop=store");
  const single=render(<B1Workspace {...props} chatEnabled/>);
  const local=await screen.findByRole("textbox",{name:"想分析的经营问题"});
  expect(local).toHaveValue("");
  fireEvent.change(local,{target:{value:"单店草稿"}});
  single.unmount();
  history.replaceState({},"",page+"?scope=all");
  const changed=render(<B1Workspace {...all} allScopeKey="owner-set-2"/>);
  expect(await screen.findByRole("textbox",{name:"想分析的经营问题"})).toHaveValue("");
  changed.unmount();
  history.replaceState({},"",page+"?scope=all");
  render(<B1Workspace {...all} initialAsOf="2026-12-11T10:00:00.000Z"/>);
  expect(await screen.findByRole("textbox",{name:"想分析的经营问题"})).toHaveValue("各店新会员数量对比");
  expect(new URL(location.href).searchParams.get("asOf")).toBe(asOf);
  expect(new URL(location.href).searchParams.has("shop")).toBe(false);
});

it.each(["#b1-traffic","#b1-data"])("跨店会话里的 %s 在同一窗口区分各店客流，无数据不显示为 0",async anchor=>{
  record={id:"group",kind:"diagnosis",title:"各店情况",period:"lastWeek",asOf,updatedAt:asOf,status:"done",
    turns:[{turnId:"group-turn",question:"情况如何？",answer:"[查看门店依据]("+anchor+")",progress:[]}]};
  history.replaceState({},"",page+"?scope=all&sessionId=group");
  render(<B1Workspace {...all}/>);
  const link=await screen.findByRole("link",{name:"查看门店依据"});
  expect(requests).toHaveLength(0);
  expect(screen.queryByRole("button",{name:/笔记|本次引用资料|报告/})).toBeNull();
  fireEvent.click(link);
  const panel=await screen.findByRole("dialog",{name:"经营依据"});
  await within(panel).findByText("暂无客流数据");
  await within(panel).findByText("未启用客流");
  expect(requests).toHaveLength(2);
  expect(requests.map(url=>url.pathname)).toEqual([shop,other].map(s=>"/api/merchant/shops/"+s.id+"/diagnosis"));
  for(const url of requests){
    expect(url.searchParams.get("period")).toBe("lastWeek");
    expect(url.searchParams.get("asOf")).toBe(asOf);
  }
  fireEvent.click(within(panel).getByRole("button",{name:/东街店/}));
  if(anchor==="#b1-data")fireEvent.click(within(panel).getByRole("button",{name:/门店客流/}));
  expect(within(panel).getByText(/暂无客流数据。/)).toBeVisible();
  expect(location.hash).toBe("#b1-traffic");
  fireEvent.click(within(panel).getByRole("button",{name:"所有门店"}));
  expect(location.hash).toBe(anchor);
  fireEvent.click(within(panel).getByRole("button",{name:/西街店/}));
  expect(within(panel).getByText("本店尚未启用客流分析。")).toBeVisible();
  expect(requests).toHaveLength(2);
  fireEvent.click(screen.getByLabelText("关闭资料面板"));
  expect(location.hash).toBe("");
  const params=new URL(location.href).searchParams;
  expect(params.get("scope")).toBe("all");
  expect(params.has("shop")).toBe(false);
  expect(params.get("sessionId")).toBe("group");
  expect(link).toBeVisible();
});

it("未开通跨店模型仍可读取依据，只请求当前页的门店",async()=>{
  const shops=Array.from({length:6},(_,i)=>({id:"store-"+i,name:"示例店 "+i,address:""}));
  render(<B1Workspace {...all} shops={shops} chatEnabled={false}/>);
  expect(await screen.findByRole("textbox")).toBeDisabled();
  expect(requests).toHaveLength(0);
  expect(screen.queryByRole("button",{name:"添加文件"})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"经营依据"}));
  await waitFor(()=>expect(requests).toHaveLength(5));
  const panel=screen.getByRole("dialog",{name:"经营依据"});
  expect(within(panel).queryByText("示例店 5")).toBeNull();
  fireEvent.click(within(panel).getByRole("button",{name:"下一页"}));
  await within(panel).findByText("暂无客流数据");
  expect(requests).toHaveLength(6);
});

it("某店读取失败时仍能查另一店，只有失败的门店需要重试",async()=>{
  const original=globalThis.fetch;
  let attempts=0;
  vi.stubGlobal("fetch",(input:RequestInfo|URL,init?:RequestInit)=>{
    if(String(input).includes("/shops/second/")&&!attempts++)return Response.json({}, {status:503});
    return original(input,init);
  });
  render(<B1Workspace {...all}/>);
  fireEvent.click(await screen.findByRole("button",{name:"经营依据"}));
  const panel=screen.getByRole("dialog",{name:"经营依据"});
  await within(panel).findByText("暂无客流数据");
  fireEvent.click(await within(panel).findByRole("button",{name:/西街店.*重试/}));
  await within(panel).findByText("未启用客流");
  expect(attempts).toBe(2);
  expect(requests.filter(url=>url.pathname.includes("/shops/store/"))).toHaveLength(1);
});

it("同一经营窗口补录两期指标，允许只填一期，发送前明确选择持久化",
  /** 实际工作台表单通过受理路由发送零、缺失、自定义指标和经营范围。 */
  async (): Promise<void> => {
    const server = fetch;
    const post = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: "未受理" }, { status: 422 }));
    vi.stubGlobal("fetch",
      /** 保留会话列表和草稿入口，只截取提交请求。 */
      (url: RequestInfo | URL, options?: RequestInit): Promise<Response> =>
        options?.method === "POST" ? post(url, options) : server(url, options),
    );
    render(<B1Workspace {...props} chatEnabled/>);
    fireEvent.click(await screen.findByRole("button", { name: "补录经营数据" }));
    const editor = within(screen.getByRole("dialog", { name: "补录经营数据" }));
    expect(editor.getByText(/本期 ·/)).toBeVisible();
    expect(editor.getByText(/上期 ·/)).toBeVisible();
    fireEvent.change(editor.getByLabelText("统计范围"), { target: { value: "午市" } });
    fireEvent.change(editor.getByRole("combobox", { name: "指标 1" }), { target: { value: "orders" } });
    fireEvent.change(editor.getByLabelText("上期（单）"), { target: { value: "0" } });
    fireEvent.click(editor.getByRole("button", { name: "添加指标" }));
    fireEvent.change(editor.getByRole("combobox", { name: "指标 2" }), { target: { value: "custom" } });
    fireEvent.change(editor.getByLabelText("指标名称"), { target: { value: "营业时长" } });
    fireEvent.change(editor.getByLabelText("单位"), { target: { value: "小时" } });
    fireEvent.change(editor.getByLabelText("本期（小时）"), { target: { value: "2.5" } });
    fireEvent.click(editor.getByLabelText("商家估算"));
    const save = editor.getByLabelText("发送时保存到本店");
    expect(save).not.toBeChecked();
    fireEvent.click(save);
    fireEvent.click(editor.getByRole("button", { name: "附到本轮问题" }));
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await screen.findByText("未受理");
    const payload = JSON.parse(String(post.mock.calls[0][1]?.body));
    expect(payload.supplement).toEqual({ scope: "午市", saveToShop: true, estimated: true,
      metrics: [{ metric: "orders", previous: 0 }, { label: "营业时长", unit: "小时", current: 2.5 }] });
    expect(screen.queryByText(/已保存到本店/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /午市 · 2 项补录/ }));
    expect(screen.getByLabelText("本期（小时）")).toHaveValue(2.5);
    expect(screen.getByLabelText("上期（单）")).toHaveValue(0);
    expect(screen.getByLabelText("本期（单）")).toHaveValue(null);
    expect(post).toHaveBeenCalledOnce();
  },
);

it("会话开关之外还须手填本轮长期授权原话，发送前可以移除或改为仅本轮补录",
  /** 已开启自动整理也不默认选中原问题，只有明确填写的内容才能送达会话受理接口。 */
  async (): Promise<void> => {
    const server = fetch, sessionId = crypto.randomUUID();
    record = { id: sessionId, kind: "diagnosis", title: "问客流", status: "done", period: "week", asOf, updatedAt: asOf,
      turns: [{ question: "看看门口", answer: "本期有记录", progress: [] }] };
    history.replaceState({}, "", "?sessionId=" + sessionId);
    let enabled = false;
    const post = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: "未受理" }, { status: 422 }));
    vi.stubGlobal("fetch",
      /** 只保存合成的会话开关，记录实际发出的授权内容。 */
      async (url: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
        if (String(url).includes("/notes")) {
          if (options?.method === "PUT") {
            const body = JSON.parse(String(options.body));
            expect(body.sessionId).toBe(sessionId);
            enabled = body.autoCapture;
          }
          return Response.json({ autoCapture: enabled, captureStatus: "idle" });
        }
        return options?.method === "POST" ? post(url, options) : server(url, options);
      },
    );
    render(<B1Workspace {...props} chatEnabled/>);
    fireEvent.change(await screen.findByRole("textbox", { name: "想分析的经营问题" }), { target: { value: "帮我查看客流" } });
    fireEvent.click(screen.getByRole("button", { name: "授权自动整理" }));
    const activate = await screen.findByRole("checkbox", { name: /逐轮授权/ });
    expect(activate).not.toBeChecked();
    expect(screen.queryByLabelText("本轮授权原话")).toBeNull();
    fireEvent.click(activate);
    const quote = await screen.findByLabelText("本轮授权原话");
    expect(quote).toHaveValue("");
    fireEvent.change(quote, { target: { value: "东门施工" } });
    fireEvent.click(screen.getByRole("button", { name: "同意长期保存这段原话" }));
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await screen.findByText("未受理");
    expect(JSON.parse(String(post.mock.calls[0][1]?.body))).toMatchObject({
      sessionId, captureText: "东门施工", message: "帮我查看客流\n东门施工", evidenceScope: "store",
    });
    expect(screen.getByRole("button", { name: /授权长期保存 · 东门施工/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "补录经营数据" }));
    fireEvent.change(screen.getByLabelText("统计范围"), { target: { value: "全天" } });
    fireEvent.change(screen.getByRole("combobox", { name: "指标 1" }), { target: { value: "visitors" } });
    fireEvent.change(screen.getByLabelText("本期（人）"), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "附到本轮问题" }));
    expect(screen.queryByRole("button", { name: /授权自动整理|授权长期保存/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "移除补录" }));
    expect(screen.queryByRole("button", { name: /授权长期保存/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "授权自动整理" }));
    expect(await screen.findByLabelText("本轮授权原话")).toHaveValue("");
    expect(post).toHaveBeenCalledOnce();
  },
);
