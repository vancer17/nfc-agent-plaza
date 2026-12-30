/** 入口保留工作台导航，未开通对话的门店也保留会话布局。 */
import {afterAll,afterEach,beforeAll,beforeEach,expect,it,vi} from "vitest";
import {fireEvent,render,screen,within} from "@testing-library/react";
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
    return Response.json({}, { status: 404 });
  });
});
afterEach(()=>vi.unstubAllGlobals());

it("未开通模型时仍有会话列表、欢迎页和禁用输入栏，不再开放独立核对入口",async()=>{
  render(<B1Workspace {...props}/>);
  const welcome=await screen.findByRole("heading",{name:"今天想聊聊店里的什么事？"});
  expect(screen.getByRole("navigation",{name:"本店会话"})).toBeVisible();
  expect(screen.getByRole("button",{name:"新建诊断"})).toBeEnabled();
  expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toBeDisabled();
  expect(screen.queryByRole("button",{name:"分析报表"})).toBeNull();
  expect(screen.getByRole("combobox",{name:"门店范围"})).toHaveValue(shop.id);
  expect(screen.queryByText("数据来源")).toBeNull();
  expect(requests).toHaveLength(0);
  expect(screen.queryByRole("button", { name: /经营依据/ })).toBeNull();
  expect(welcome).toBeVisible();
});

it("多店切换保留门店维度，不从前一家门店携带周期和草稿",async()=>{
  render(<B1Workspace {...props} chatEnabled shops={[shop,other]} period="lastWeek"/>);
  await screen.findByRole("button",{name:"实收为什么少了？"});
  expect(screen.queryByText(/为什么生意不好|越来越少/)).toBeNull();
  fireEvent.change(screen.getByRole("combobox",{name:"门店范围"}),{target:{value:other.id}});
  expect(push).toHaveBeenCalledWith(page+"?shop=second");
  fireEvent.change(screen.getByRole("combobox",{name:"门店范围"}),{target:{value:""}});
  expect(push).toHaveBeenLastCalledWith(page+"?scope=all");
});

it.each([true,false])("资料空间不再跳转到独立核对面板，对话启用状态为 %s",async chatEnabled=>{
  render(<B1Workspace {...props} chatEnabled={chatEnabled}/>);
  await screen.findByRole("heading",{name:"今天想聊聊店里的什么事？"});
  expect(screen.queryByRole("button",{name:"分析报表"})).toBeNull();
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByRole("button",{name:"资料空间"}));
  expect(await screen.findByRole("dialog",{name:"资料空间"})).toBeVisible();
  expect(screen.queryByRole("button", { name: "经营依据" })).toBeNull();
  fireEvent.click(screen.getByLabelText("关闭资料面板"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests).toHaveLength(0);
});

it.each(["#b1-traffic", "#b1-data"])("旧链接 %s 清除失效锚点，保留原时段和草稿",
  /** 处理旧地址时不另发起核对请求，也不改变当前选店。 */
  async (anchor: string): Promise<void> => {
    history.replaceState({}, "", page + "?shop=store&period=lastWeek&asOf=" + asOf + "&draft=prior" + anchor);
    render(<B1Workspace {...props} period="lastWeek" chatEnabled/>);
    await screen.findByRole("textbox", { name: "想分析的经营问题" });
    expect(location.hash).toBe("");
    const params = new URL(location.href).searchParams;
    expect(params.get("period")).toBe("lastWeek");
    expect(params.get("asOf")).toBe(asOf);
    expect(params.get("draft")).toBe("prior");
    expect(requests).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it.each([true,false])("即使模型关闭仍可恢复历史报表并新建诊断，已归档为 %s",async archived=>{
  record={id:"prior",kind:"workbook",title:"销售概况",period:"lastWeek",asOf,updatedAt:asOf,status:"done",
    archivedAt:archived?asOf:undefined,turns:[],workbook:{fileName:"周报.csv",question:"哪一天最多？",
      report:{summary:"周一最多",columns:["日期"],rows:[["周一"]],query:"SELECT day FROM data",partial:false,inputRows:7}}};
  sessionStorage.setItem("b1:last-session:v2:store","prior");
  render(<B1Workspace {...props}/>);
  await screen.findByText("周一最多");
  expect(screen.queryByRole("button", { name: "分析报表" })).toBeNull();
  const list=await screen.findByRole("navigation",{name:"本店会话"});
  expect(await within(list).findByTitle("销售概况")).toBeVisible();
  expect(screen.queryByText(/查看实际查询|SELECT|发起新的单表查询/)).toBeNull();
  expect(new URL(location.href).searchParams.get("period")).toBe("lastWeek");
  fireEvent.click(screen.getByRole("button",{name:"新建诊断"}));
  await screen.findByRole("heading",{name:"今天想聊聊店里的什么事？"});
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
  expect(screen.queryByRole("button",{name:/添加资料|上传文件|拍摄门店现场|资料空间|分析报表/})).toBeNull();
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

it.each(["#b1-traffic","#b1-data"])("跨店历史中的 %s 只显示原文，保留当前会话和范围",async anchor=>{
  record={id:"group",kind:"diagnosis",title:"各店情况",period:"lastWeek",asOf,updatedAt:asOf,status:"done",
    turns:[{turnId:"group-turn",question:"情况如何？",answer:"[查看门店依据]("+anchor+")",progress:[]}]};
  history.replaceState({},"",page+"?scope=all&sessionId=group");
  render(<B1Workspace {...all}/>);
  expect(await screen.findByText("查看门店依据")).toBeVisible();
  expect(screen.queryByRole("link", { name:"查看门店依据" })).toBeNull();
  expect(screen.queryByRole("button",{name:/笔记|本次引用资料|报告/})).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests).toHaveLength(0);
  const params=new URL(location.href).searchParams;
  expect(params.get("scope")).toBe("all");
  expect(params.has("shop")).toBe(false);
  expect(params.get("sessionId")).toBe("group");
});

it("未开通跨店模型不读取各门店资料",
  /** 关闭对话时同样不提供独立经营依据入口。 */
  async (): Promise<void> => {
    render(<B1Workspace {...all} chatEnabled={false}/>);
    expect(await screen.findByRole("textbox")).toBeDisabled();
    expect(requests).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /添加资料|经营依据/ })).toBeNull();
  },
);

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
    fireEvent.click(await screen.findByRole("button", { name: "添加资料" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "添加资料" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "添加资料" }));
    fireEvent.click(screen.getByRole("button", { name: "补录经营数据" }));
    fireEvent.change(screen.getByLabelText("统计范围"), { target: { value: "全天" } });
    fireEvent.change(screen.getByRole("combobox", { name: "指标 1" }), { target: { value: "visitors" } });
    fireEvent.change(screen.getByLabelText("本期（人）"), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "附到本轮问题" }));
    expect(screen.queryByRole("button", { name: /授权自动整理|授权长期保存/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "移除补录" }));
    expect(screen.queryByRole("button", { name: /授权长期保存/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "添加资料" }));
    fireEvent.click(screen.getByRole("button", { name: "授权自动整理" }));
    expect(await screen.findByLabelText("本轮授权原话")).toHaveValue("");
    expect(post).toHaveBeenCalledOnce();
  },
);

it.each([true, false])("从加号打开资料空间并取消，保留问题和已有资料范围，触屏为 %s",
  /** 手机从文件页上传，桌面同时保留本机上传快捷操作。 */
  async (compact: boolean): Promise<void> => {
    const media = { matches: compact, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal("matchMedia",
      /** 模拟浏览器主指针和视口条件。 */
      (): typeof media => media,
    );
    render(<B1Workspace {...props} chatEnabled/>);
    const input = await screen.findByRole("textbox", { name: "想分析的经营问题" });
    fireEvent.change(input, { target: { value: "昨天实收多少？" } });
    fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
    expect(Boolean(screen.queryByRole("button", { name: "从设备上传文件" }))).toBe(!compact);
    fireEvent.click(screen.getByRole("button", { name: compact ? "文件" : "添加资料空间文件" }));
    const panel = within(await screen.findByRole("dialog", { name: compact ? "添加文件" : "从资料空间添加" }));
    expect(panel.getByRole("button", { name: "上传文件" })).toBeEnabled();
    expect(panel.getByRole("searchbox", { name: "搜索资料空间" })).toBeVisible();
    expect(panel.getByRole("button", { name: compact ? "列表视图" : "网格视图" })).toBeVisible();
    expect(panel.queryByRole("button", { name: "添加到消息" })).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "关闭资料面板" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(input).toHaveValue("昨天实收多少？");
    expect(screen.queryByRole("radio", { name: "仅用选中文件" })).toBeNull();
    expect(requests).toHaveLength(0);
  },
);
