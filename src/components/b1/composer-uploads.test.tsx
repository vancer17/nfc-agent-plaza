/** B1 附件上传与业务追问按草稿和稳定编号绑定。 */
import {afterEach,expect,it,vi} from "vitest";
import {act,fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {ReplyComposer,type UserInput} from "./chat-composer";

const props={shopId:"store",shopName:"演示店",storageKey:"draft-A",hasThread:false,getLocation:()=>({draftId:"A"}),onSend:vi.fn(async()=>true)};
const question = { id: "问1", questionIds: ["first"], questions: ["客流如何？"], choices: [[]],
  choiceIds: [[]], multiSelect: [false], expiresAt: "2027-01-01T00:00:00.000Z" };
const photo=()=>new File(["picture"],"门头.png",{type:"image/png"});
const pdf=()=>new File(["doc"],"账单.pdf",{type:"application/pdf"});
const received=(name:string)=>Response.json({item:{id:"ref-"+name,title:name,mime:name.endsWith(".png")?"image/png":"application/pdf",url:"/private/"+name}});
function paste(input:HTMLElement,files:File[],text=""){
  return fireEvent.paste(input,{clipboardData:{files,items:files.map(file=>({kind:"file",getAsFile:()=>file})),getData:()=>text}});
}
afterEach(()=>{sessionStorage.clear();vi.unstubAllGlobals();props.onSend.mockClear();});

it("追问重新确认图片后可以继续，许可不随草稿刷新或处理方变化而恢复",
  /** 同名不同版本分别选择，最终按清单序号发送，文档不得进入图片集合。 */
  async (): Promise<void> => {
    const files = [
      { id: "front", title: "现场.jpg", version: 1, mime: "image/jpeg" },
      { id: "table", title: "数据.csv", version: 1, mime: "text/csv" },
      { id: "side", title: "现场.jpg", version: 2, mime: "image/jpeg" },
    ];
    const inherited = { inheritedFiles: files, inheritedIds: ["front", "table", "side"] };
    const processor = { id: "a".repeat(64), label: "图文模型甲" };
    const view = <ReplyComposer {...props} {...inherited} question={question} processor={processor} inheritedScope="selectedFiles"/>;
    const page = render(view);
    expect(screen.getByRole("button", { name: "提交补充信息" })).toBeDisabled();
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", { name: /3. 现场.jpg · v2/ }));
    expect(screen.getByRole("button", { name: "提交补充信息" })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "请继续" } });
    page.unmount();
    const restored = render(view);
    expect(screen.getByRole("textbox")).toHaveValue("请继续");
    expect(screen.getByRole("checkbox", { name: /v2/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: /v2/ }));
    restored.rerender(<ReplyComposer {...props} {...inherited} question={question} inheritedScope="selectedFiles"
      processor={{ id: "b".repeat(64), label: "图文模型乙" }}/>);
    expect(screen.getByRole("checkbox", { name: /v2/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: /v2/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /v1/ }));
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await waitFor(
      /** 点击顺序与清单顺序相反，提交仍应遵从清单。 */
      (): void => {
        expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
          imageFileIds: ["front", "side"], workspaceFileIds: inherited.inheritedIds, evidenceScope: "selectedFiles",
        }));
      },
    );
  },
);

it("普通粘贴保留原生文本，图文混合替换选区，重复的剪贴板表示只上传一次，发送稳定引用",
  /** 验证从剪贴板选入本轮的附件只在上传成功后提交。 */
  async (): Promise<void> => {
  let finish!:(response:Response)=>void;
  const request=vi.fn<typeof fetch>().mockReturnValue(new Promise(resolve=>{finish=resolve;}));
  vi.stubGlobal("fetch",request);render(<ReplyComposer {...props}/>);
  const box=screen.getByRole("textbox") as HTMLTextAreaElement;
  expect(paste(box,[],"文本")).toBe(true);
  fireEvent.change(box,{target:{value:"原说明"}});box.setSelectionRange(1,2);
  expect(paste(box,[photo()],"有图")).toBe(false);
  expect(box).toHaveValue("原有图明");
  const tray=screen.getByRole("group",{name:"本轮所选资料"});
  expect(tray.compareDocumentPosition(box)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("button",{name:"发送经营问题"})).toBeDisabled();
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(1));
  const data=request.mock.calls[0][1]?.body as FormData;
  expect(data.get("draftId")).toBe("A");expect(data.get("scope")).toBe("session");
  finish(received("门头.png"));await screen.findByRole("button",{name:"预览 门头.png"});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await waitFor(
    /** 粘贴图片和文字沿用本店数据，文件引用不代表图片发送许可。 */
    (): void => expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      message: "原有图明", workspaceFileIds: ["ref-门头.png"], evidenceScope: "store",
    })),
  );
  expect(JSON.stringify(props.onSend.mock.calls)).not.toContain("imageFileIds");
});

it("澄清附件失败逐项重试，切换草稿不会串入迟到回执，同一原件沿用上传标识",
  /** 上传失败重试和草稿恢复使用同一业务编号，旧回执不串入其它问题。 */
  async (): Promise<void> => {
  const pending:Array<(r:Response)=>void>=[];
  const request=vi.fn<typeof fetch>().mockImplementation(()=>new Promise(resolve=>pending.push(resolve)));
  vi.stubGlobal("fetch",request);
  const qa=question;
  const page=render(<ReplyComposer {...props} question={qa} inheritedScope="selectedFiles"/>);
  paste(screen.getByRole("textbox"),[pdf()],"上午较多");
  await waitFor(()=>expect(pending).toHaveLength(1));
  pending[0](Response.json({error:"连接中断"},{status:503}));
  fireEvent.click(await screen.findByRole("button",{name:"重试上传 账单.pdf"}));
  await waitFor(()=>expect(pending).toHaveLength(2));
  page.unmount();
  const b=render(<ReplyComposer {...props} storageKey="draft-B" getLocation={()=>({draftId:"B"})}/>);
  await act(async()=>{pending[1](received("账单.pdf"));});
  expect(screen.queryByText("账单.pdf")).toBeNull();expect(sessionStorage.getItem("draft-B")).toBeNull();
  b.unmount();
  render(<ReplyComposer {...props} question={qa} inheritedScope="selectedFiles"/>);
  await waitFor(()=>expect(pending).toHaveLength(3));
  const ids=request.mock.calls.map(([,options])=>(options?.body as FormData).get("requestId"));
  expect(new Set(ids).size).toBe(1);
  pending[2](received("账单.pdf"));await screen.findByRole("button",{name:"移除 账单.pdf"});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  await waitFor(
    /** 检查草稿重试后仍使用同一题号和最小文件范围。 */
    (): void => expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      clarificationId:"问1", responses:[{questionId:"first",choiceIds:[],text:"上午较多"}],
      evidenceScope:"selectedFiles", workspaceFileIds:["ref-账单.pdf"],
    })),
  );
});

it("批量文件不会越过八份和两项并发，移除已取消任务后迟到回执无效",async()=>{
  const pending:Array<(r:Response)=>void>=[];
  const request=vi.fn<typeof fetch>().mockImplementation(()=>new Promise(resolve=>pending.push(resolve)));
  vi.stubGlobal("fetch",request);render(<ReplyComposer {...props}/>);
  const files=Array.from({length:9},(_,i)=>new File(["one"],"行"+i+".txt"));
  fireEvent.change(screen.getByLabelText("选择本机资料文件"),{target:{files}});
  expect(await screen.findByRole("alert")).toHaveTextContent("最多可添加 8");
  await waitFor(()=>expect(pending).toHaveLength(2));
  fireEvent.click(screen.getByRole("button",{name:"取消上传 行0.txt"}));
  await waitFor(()=>expect(pending).toHaveLength(3));
  await act(async()=>pending[0](received("行0.txt")));
  expect(screen.queryByText("行0.txt")).toBeNull();
  expect(screen.queryByText("行8.txt")).toBeNull();
});

it("两份附件并发逆序返回时，提交仍沿用店主原来的选取顺序",
  /** 验证与上传顺序无关的选中列表和最终提交编号。 */
  async (): Promise<void> => {
  const pending:Array<(r:Response)=>void>=[];
  vi.stubGlobal("fetch",vi.fn(()=>new Promise<Response>(resolve=>pending.push(resolve))));
  render(<ReplyComposer {...props}/>);
  paste(screen.getByRole("textbox"),[photo(),pdf()]);
  await waitFor(()=>expect(pending).toHaveLength(2));
  pending[1](received("账单.pdf"));await screen.findByRole("button",{name:"移除 账单.pdf"});
  const tray=screen.getByRole("group",{name:"本轮所选资料"});
  expect(within(tray).getByRole("button",{name:"取消上传 门头.png"}).compareDocumentPosition(
    within(tray).getByRole("link",{name:"账单.pdf"}))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  pending[0](received("门头.png"));await screen.findByRole("button",{name:"预览 门头.png"});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await waitFor(
    /** 仅上传附件也沿用默认范围，仍按用户选择顺序传递版本编号。 */
    (): void => expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      message:"请查看本次所附资料。", attachmentsOnly:true, evidenceScope:"store", workspaceFileIds:["ref-门头.png","ref-账单.pdf"],
    })),
  );
});

it("澄清草稿中按实际顺序预览图片，移除仅影响本次附件",
  /** 核对带文字的追问草稿可以预览并单独移除选中文件。 */
  async (): Promise<void> => {
  const refs=[{id:"a",title:"门头.png",mime:"image/png",url:"/current/a"},{id:"b",title:"店内.png",mime:"image/png",url:"/current/b"}];
  sessionStorage.setItem(props.storageKey,JSON.stringify({references:refs,responses:[{questionId:"first",choiceIds:[],text:"入口在西侧"}]}));
  render(<ReplyComposer {...props} question={question} inheritedScope="selectedFiles"/>);
  const box=screen.getByRole("textbox"),tray=screen.getByRole("group",{name:"本轮所选资料"});
  expect(tray.compareDocumentPosition(box)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"预览 店内.png"}));
  const dialog=await screen.findByRole("dialog",{name:"图片查看器"});
  expect(within(dialog).getByRole("img",{name:"店内.png"})).toHaveAttribute("src","/current/b");
  fireEvent.click(within(dialog).getByRole("button",{name:"上一张"}));
  expect(within(dialog).getByRole("img",{name:"门头.png"})).toHaveAttribute("src","/current/a");
  fireEvent.keyDown(dialog,{key:"Escape"});fireEvent.click(screen.getByRole("button",{name:"移除 店内.png"}));
  expect(box).toHaveValue("入口在西侧");expect(within(tray).queryByRole("button",{name:"预览 店内.png"})).toBeNull();
});

it("已有会话按草稿暂存，新选文件排在原有七份之后，超额不能上传",
  /** 一次受理的数量取完整清单，原有文件也占用可选位置。 */
  async (): Promise<void> => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(received("账单.pdf"));
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    vi.stubGlobal("fetch", request);
    render(<ReplyComposer {...props} question={question} sessionId="s" inheritedScope="selectedFiles"
      inheritedIds={ids} inheritedFiles={ids.map(
        /** 准备服务端已确认的文件，显示与问题相同的顺序。 */
        (id: string): {id:string;title:string} => ({ id, title: id + ".csv" }),
      )} getLocation={
        /** 已有对话的暂存操作包含会话归属。 */
        (): {sessionId:string;draftId:string} => ({ sessionId: "s", draftId: "d" })
      }/>);
    const tray = screen.getByRole("group", { name: "本轮所选资料" });
    expect(within(tray).getAllByRole("link")).toHaveLength(7);
    expect(screen.getByRole("button", { name: "提交补充信息" })).toBeDisabled();
    paste(screen.getByRole("textbox"), [pdf(), photo()]);
    await screen.findByRole("button", { name: "移除 账单.pdf" });
    expect(screen.getByRole("alert")).toHaveTextContent("最多可添加 8");
    expect(request).toHaveBeenCalledTimes(1);
    const body = request.mock.calls[0][1]?.body;
    if (!(body instanceof FormData)) throw new Error("必须使用表单上传。");
    expect(body.get("draftId")).toBe("d");
    expect(body.get("sessionId")).toBe("s");
    expect(body.has("retain")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({ workspaceFileIds: [...ids, "ref-账单.pdf"] }));
  },
);

it("移除最后一份原文件后提交空清单，仍需独立目标，不能沿用答案和临时位置",
  /** 防止已取消的文件在服务端以缺失参数为由复活。 */
  (): void => {
    render(<ReplyComposer {...props} question={question} inheritedIds={["a"]} inheritedFiles={[{id:"a", title:"a.csv"}]}
      rejected={{ pin: { lat: 30, lng: 110, label: "旧入口", source: "manual", crs: "wgs84" } }}/>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "本店原话" } });
    fireEvent.click(screen.getByRole("button", { name: "移除 a.csv" }));
    expect(screen.getByRole("button", { name: "提交补充信息" })).toBeDisabled();
    const target = screen.getByRole("textbox", { name: "确认本次分析目标" });
    expect(target).toHaveValue("");
    fireEvent.change(target, { target: { value: "只看店内客流" } });
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      confirmedGoal: "只看店内客流", message: "只看店内客流", evidenceScope: "store", workspaceFileIds: [],
    }));
    expect(JSON.stringify(props.onSend.mock.calls)).not.toMatch(/旧入口|本店原话|responses|location/);
  },
);

it("入口仅在本次答复的位置字段传递，刷新不恢复临时授权",
  /** 未受理时允许原页面重试，不能将坐标和地点名称嵌入原问题或本地草稿。 */
  async (): Promise<void> => {
    const send = vi.fn<(input: UserInput) => Promise<boolean>>().mockResolvedValue(false);
    const pin = { lat: 30, lng: 110, label: "新入口", source: "manual" as const, crs: "wgs84" as const };
    const page = render(<ReplyComposer {...props} onSend={send} question={question} rejected={{ pin }}/>);
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await waitFor(
      /** 入口坐标仅出现在本轮单独的位置字段。 */
      (): void => expect(send).toHaveBeenCalledWith(expect.objectContaining({
        location: { label: pin.label, latitude: 30, longitude: 110 }, message: "请结合本轮标注的门店入口分析。",
      })),
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "工作日" } });
    expect(sessionStorage.getItem(props.storageKey) ?? "").not.toContain(pin.label);
    page.unmount();
    render(<ReplyComposer {...props} onSend={send} question={question}/>);
    expect(screen.queryByText(/新入口/)).toBeNull();
    expect(screen.queryByRole("button", { name: "移除入口标注" })).toBeNull();
    expect(screen.getByRole("button", { name: "在地图上标注门店入口" })).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue("工作日");
  },
);

it("从设备添加文件保留本轮入口和原话，画面需要重新确认",
  /** 图片许可绑定附件清单，入口与原话授权独立于附件。 */
  async (): Promise<void> => {
    const pin = { lat: 30, lng: 110, label: "东侧入口", source: "manual" as const, crs: "wgs84" as const };
    const captureText = "东门施工";
    const send = vi.fn<(input: UserInput) => Promise<boolean>>().mockResolvedValue(true);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(received("门头.png"))
      .mockResolvedValueOnce(received("账单.pdf")));
    render(<ReplyComposer {...props} sessionId="orders" onSend={send} rejected={{ pin, captureText }}
      processor={{ id: "a".repeat(64), label: "图文模型甲" }}/>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "东门施工期间客流如何？" } });
    fireEvent.change(screen.getByLabelText("选择本机资料文件"), { target: { files: [photo()] } });
    fireEvent.click(await screen.findByRole("checkbox", { name: /门头.png/ }));
    expect(screen.getByRole("checkbox", { name: /门头.png/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText("选择本机资料文件"), { target: { files: [pdf()] } });
    await screen.findByRole("button", { name: "移除 账单.pdf" });
    expect(screen.getByRole("checkbox", { name: /门头.png/ })).not.toBeChecked();
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      message: "东门施工期间客流如何？", workspaceFileIds: ["ref-门头.png", "ref-账单.pdf"], evidenceScope: "store", captureText,
      location: { label: pin.label, latitude: 30, longitude: 110 },
    }));
    expect(send.mock.calls[0][0].imageFileIds).toBeUndefined();
  },
);

it("旧版仅选文件草稿追加账单仍保持原限制",
  /** 兼容普通续问之外的本地旧草稿，不能因新增附件而放宽授权。 */
  async (): Promise<void> => {
    sessionStorage.setItem(props.storageKey, JSON.stringify({
      text: "两周合计多少？", includeStore: false, references: [{ id: "old", title: "上周.csv" }],
    }));
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(received("账单.pdf")));
    render(<ReplyComposer {...props}/>);
    expect(screen.getByRole("textbox")).toHaveValue("两周合计多少？");
    fireEvent.change(screen.getByLabelText("选择本机资料文件"), { target: { files: [pdf()] } });
    await screen.findByRole("button", { name: "移除 账单.pdf" });
    expect(screen.getByText("沿用原问题范围，仅用选中文件")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      message: "两周合计多少？", workspaceFileIds: ["old", "ref-账单.pdf"], evidenceScope: "selectedFiles",
    }));
  },
);
