/** 应用工厂浏览器契约与交互。仅替换 HTTP 回执，业务事务和授权由服务端用例单独覆盖。 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { examples, templates, type FactoryApp, type FactoryRow } from "@/domain/app-factory/model";
import type { SqlApp } from "@/domain/app-factory/sql-model";
import { FactoryWorkspace } from "./workspace";

vi.mock("next/navigation", /** 只需要既有门店选择器依赖的导航实例。 */ () => ({
  useRouter: /** 这些测试直接由服务器属性切换门店。 */ () => ({push:vi.fn()}),
}));

const shop = { shopId:"s", shopName:"东街店", shops:[{id:"s", name:"东街店"}] };
const draft: FactoryApp = {
  id:"a", shopId:"s", shopName:"东街店", spec:templates.laundry, revision:1, history:[], check:null, live:null,
  version:0, active:false, previous:false, changed:true, canUndo:false, task:null, updatedAt:1,
};
const catalog = {apps:[],create:true,legacy:true};
const project:SqlApp = {
  id:"p",shopId:"s",shopName:"东街店",title:"乐谱借阅",draftTitle:"乐谱借阅",description:"借出和归还",
  active:false,version:0,changed:true,stage:null,engine:"sqlpage",updatedAt:1,activatedAt:0,revision:2,
  hasDraft:true,canGenerate:true,canUndo:false,checks:["表单读回"],versions:[],history:[],task:null,
};
const row: FactoryRow = { id:8, values:examples.laundry[0] };
const page = { rows:[row], total:1 };

/** 记录每一次请求及其实际参数，便于验证只在确认后写入指定范围。 */
function respond(...bodies: unknown[]) {
  const api = vi.fn<(url:string, init:RequestInit) => Promise<Response>>(/** 预期之外的请求一律报错。 */ async (): Promise<Response> => {
    const body = bodies.shift();
    if (!body) throw new Error("意外请求");
    return body instanceof Response ? body : Response.json(body);
  });
  vi.stubGlobal("fetch", api);
  return api;
}

/** 用户从明确的单店深链恢复旧草稿。 */
function loadDraft(): void {
  window.history.replaceState(null, "", "/agents/app-factory?shop=s#app/a/draft");
  render(<FactoryWorkspace {...shop} />);
}

/** 点击可访问的页面操作。 */
function click(name: string | RegExp): void { fireEvent.click(screen.getByRole("button", { name })); }

afterEach(/** 移除浏览器状态，避免上一个用例污染下一家店。 */ (): void => {
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

it("读取表格只做识别，确认后的结构可纠正名称和移除可选列，不重发附件", /** 接入真实客户端封装检查请求。 */ async (): Promise<void> => {
  window.history.replaceState(null,"","/agents/app-factory?shop=s#legacy");
  const api = respond(templates.laundry, draft, page);
  render(<FactoryWorkspace {...shop} />);
  const sheet = new File(["fixture"], "收衣表.xlsx");
  fireEvent.change(screen.getByLabelText("选择表格"), { target:{ files:[sheet] } });
  expect(api).not.toHaveBeenCalled();
  click("开始搭建");
  await screen.findByText("核对应用内容");
  expect(api).toHaveBeenCalledTimes(1);
  expect(api.mock.calls[0][1].body).toBeInstanceOf(FormData);
  fireEvent.change(screen.getByLabelText("衣物名称字段名"), { target:{value:"收件衣物"} });
  fireEvent.click(screen.getByLabelText("保留衣物备注"));
  expect(screen.getByLabelText("保留单号")).toBeDisabled();
  click("生成应用");
  await screen.findByText(/藏青风衣/);
  const create = JSON.parse(String(api.mock.calls[1][1].body));
  expect(create).toMatchObject({action:"create", spec:{kind:"laundry"}});
  expect(create.spec.fields).toHaveLength(7);
  expect(create.spec.fields).toContainEqual(expect.objectContaining({key:"item", label:"收件衣物"}));
  expect(create).not.toHaveProperty("file");
  expect(location.hash).toBe("#app/a/draft");
});

it("对话更新后保持原工单和输入，编辑只发送发生变化的字段，内部柜号不进入顾客预览",
  /** 同一条记录在字段扩展前后都能编辑。 */ async (): Promise<void> => {
    const updated: FactoryApp = { ...draft, revision:3, canUndo:true, spec:{...draft.spec, fields:[...draft.spec.fields,
      {key:"locker", label:"柜号", type:"text", internal:true, required:false},
    ]}};
    const saved = { id:row.id, values:{ ...row.values, customer:"许女士", locker:"B19" } };
    const api = respond(draft, page,
      {...draft, task:{action:"modify", id:"t", stage:"同步字段", error:null}}, updated, page, saved, {rows:[saved], total:1});
    loadDraft();
    await screen.findByText(/藏青风衣/);
    click(/藏青风衣/);
    fireEvent.change(screen.getByLabelText(/顾客称呼/), {target:{value:"许女士"}});
    click("对话");
    fireEvent.change(screen.getByLabelText("修改应用的要求"), {target:{value:"增加柜号，仅店内可见"}});
    click("发送修改要求");
    await screen.findByText("同步字段");
    const locker = await screen.findByLabelText(/柜号/, {}, {timeout:3500});
    expect(screen.getByLabelText(/顾客称呼/)).toHaveValue("许女士");
    fireEvent.change(locker, {target:{value:"B19"}});
    click("保存样例");
    await screen.findByText(/许女士/);
    expect(JSON.parse(String(api.mock.calls[5][1].body))).toEqual({
      action:"save", revision:3, rowId:8, live:false, values:{customer:"许女士", locker:"B19"},
    });
    click("顾客");
    const preview = within(screen.getByRole("region", {name:"试用预览"}));
    expect(preview.getByText("只读演示")).toBeVisible();
    expect(preview.queryByText(/B19|领口油渍/)).toBeNull();
    expect(preview.queryByRole("button", {name:"收衣登记"})).toBeNull();
  });

it("检查失败阻止发布，只有修复回执与再次确认后才切换真实入口",
  /** 未通过检查与预览成功是不同的界面状态。 */ async (): Promise<void> => {
    const failed = { ...draft, check:{passed:false, items:[{ label:"读回", detail:"结果不一致", ok:false }]} };
    const checked = { ...draft, revision:3, check:{passed:true, items:[{ label:"读回", detail:"结果一致", ok:true }]} };
    const live = { ...checked, live:draft.spec, active:true, version:1, changed:false };
    const api = respond(failed, page, {...draft, task:{action:"repair", id:"t", stage:"重测", error:null}},
      checked, {...checked, task:{action:"publish", id:"t2", stage:"发布", error:null}}, live, {rows:[], total:0});
    loadDraft();
    await screen.findByText(/藏青风衣/);
    click("发布检查");
    expect(screen.getByText("结果不一致")).toBeVisible();
    expect(screen.queryByRole("button", {name:"确认发布范围"})).toBeNull();
    click("修复并重测");
    await screen.findByText("内部试用检查通过", {}, {timeout:3500});
    click("确认发布范围");
    expect(screen.getByText("仅我在本店使用")).toBeVisible();
    expect(api).toHaveBeenCalledTimes(4);
    click("确认发布");
    await screen.findByText("已发布 v1", {}, {timeout:3500});
    click("打开应用");
    await screen.findByText(/还没有工单/);
    expect(api.mock.calls.at(-1)?.[0]).toContain("space=live");
    expect(location.hash).toBe("#app/a/live");
    expect(screen.queryByText("顾客")).toBeNull();
  }, 10000);

it("切到所有门店清空单店需求，只提供目录和返回单店入口", /** 跨店视图不可直接开通或写入。 */ async (): Promise<void> => {
  const api = respond(catalog,{create:false,legacy:true,apps:[{engine:"baserow",id: draft.id, shopId: draft.shopId, shopName: draft.shopName, title: draft.spec.title,
    active: false, version: 0, changed: true, stage: null }]},catalog);
  const view = render(<FactoryWorkspace {...shop} />);
  fireEvent.change(await screen.findByLabelText("描述门店应用需求"), {target:{value:"门店需求"}});
  view.rerender(<FactoryWorkspace {...shop} shopId={null} shopName="所有门店" />);
  await screen.findByText("洗护工单");
  expect(screen.queryByText("继续搭建")).toBeNull();
  expect(screen.getByRole("link", {name:"切到单店"})).toHaveAttribute("href","/agents/app-factory?shop=s#app/a/draft");
  expect(api.mock.calls[1][0]).toContain("scope=all");
  view.rerender(<FactoryWorkspace {...shop} />);
  expect(await screen.findByLabelText("描述门店应用需求")).toHaveValue("");
});

it("同一次字段确认在响应丢失后重试不会重复创建", /** 检查真实客户端的请求标识。 */ async (): Promise<void> => {
  window.history.replaceState(null,"","/agents/app-factory?shop=s#legacy");
  const api = respond(Response.json({error:"响应未收到"}, { status:502 }), draft, page);
  render(<FactoryWorkspace {...shop} />);
  click(/拍单据做工单/);
  click("生成应用");
  await screen.findByText("响应未收到");
  click("生成应用");
  await screen.findByText(/藏青风衣/);
  const first = JSON.parse(String(api.mock.calls[0][1].body));
  const next = JSON.parse(String(api.mock.calls[1][1].body));
  expect(next.requestId).toBe(first.requestId);
  expect(next.requestId).toBeTruthy();
});

it("自由需求只提交一次任务，保留移除附件后的选择，断线重试沿用同一请求号",
  /** 新建从任意行业的描述直接打开试用版。 */ async (): Promise<void> => {
    const api = respond(catalog,Response.json({error:"响应未收到"},{status:502}),project);
    render(<FactoryWorkspace {...shop}/>);
    const input=await screen.findByLabelText("描述门店应用需求");
    fireEvent.change(input,{target:{value:"给我做个乐谱借阅台账"}});
    const materials=[new File(["借阅"],"规则.pdf"),new File(["乐谱编号"],"清单.csv")];
    fireEvent.change(screen.getByLabelText("选取本机附件"),{target:{files:materials}});
    click("移除 清单.csv");
    expect(input).toHaveValue("给我做个乐谱借阅台账");
    expect(api).toHaveBeenCalledTimes(1);
    click("开始生成");
    await screen.findByText("响应未收到");
    click("开始生成");
    const frame=await screen.findByTitle("乐谱借阅试用版");
    expect(frame).toHaveAttribute("src","/api/merchant/app-factory/run/s/p/draft/index.sql");
    expect(frame).toHaveAttribute("sandbox","allow-forms allow-same-origin");
    expect(location.hash).toBe("#project/p/draft");
    const form = api.mock.calls[1][1].body, retry = api.mock.calls[2][1].body;
    if (!(form instanceof FormData) || !(retry instanceof FormData)) throw new Error("应当提交多份材料表单");
    expect(form.getAll("file")).toEqual([materials[0]]);
    expect(form.get("requestId")).toBeTruthy();
    expect(retry.get("requestId")).toBe(form.get("requestId"));
    expect(api.mock.calls[1][0]).toBe("/api/merchant/app-factory/projects?shop=s");
  });

it("经营者确认后才发布，异步完成时进入正式入口，停用后返回应用管理",
  /** 检查发布操作的版本、地址及营业版退出语义。 */ async (): Promise<void> => {
    const original={showModal:HTMLDialogElement.prototype.showModal,close:HTMLDialogElement.prototype.close};
    HTMLDialogElement.prototype.showModal=/** 模拟浏览器原生对话框。 */ function ():void { this.open=true; };
    HTMLDialogElement.prototype.close=/** 关闭当前对话框。 */ function ():void { this.open=false; };
    try {
      const live={...project,revision:4,active:true,changed:false,version:1,versions:[{title:project.title,version:1}]};
      const api=respond(project,{...project,revision:3,task:{action:"publish",id:"test",stage:"正在确认版本",error:null}},
        live,{...live,active:false},catalog);
      window.history.replaceState(null,"","/agents/app-factory?shop=s#project/p/draft");
      render(<FactoryWorkspace {...shop}/>);
      await screen.findByTitle("乐谱借阅试用版");
      click("启用应用");
      expect(screen.getByText("仅本店经营者")).toBeVisible();
      expect(api).toHaveBeenCalledTimes(1);
      click("确认启用");
      await screen.findByTitle("乐谱借阅营业版",{}, {timeout:4000});
      expect(location.hash).toBe("#project/p/live");
      expect(JSON.parse(String(api.mock.calls[1][1].body))).toEqual({action:"publish",revision:2});
      click("版本与设置");
      click("停用应用");
      click("确认停用");
      await screen.findByText("这个分类里还没有应用");
      expect(JSON.parse(String(api.mock.calls[3][1].body))).toEqual({action:"pause",revision:4});
      expect(location.hash).toBe("#library");
    } finally { Object.assign(HTMLDialogElement.prototype,original); }
  });

it("续改请求包含草稿版本且晚到回执不能接管另一项目", /** 用户切换到营业版时不等待生成。 */ async (): Promise<void> => {
  const pending=Promise.withResolvers<Response>();
  const other={...project,id:"other",active:true,title:"门店领用"};
  const api=respond(project,pending.promise,other);
  window.history.replaceState(null,"","/agents/app-factory?shop=s#project/p/draft");
  render(<FactoryWorkspace {...shop}/>);
  const input=await screen.findByLabelText("修改应用的要求");
  fireEvent.change(input,{target:{value:"增加备注栏"}});
  click("发送修改要求");
  const body=api.mock.calls[1][1].body;
  expect(body instanceof FormData && body.get("revision")).toBe("2");
  act(/** 模拟从我的应用打开另一个项目。 */ (): void => {
    window.history.replaceState(null,"","/agents/app-factory?shop=s#project/other/live");
    window.dispatchEvent(new Event("hashchange"));
  });
  await screen.findByTitle("门店领用营业版");
  await act(/** 原修改稍后受理。 */ async (): Promise<void> => {
    pending.resolve(Response.json({...project,revision:3}));
    await pending.promise;
  });
  expect(screen.getByTitle("门店领用营业版")).toBeVisible();
});
