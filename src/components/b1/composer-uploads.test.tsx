/** B1 附件上传与业务追问按草稿和稳定编号绑定。 */
import {afterEach,expect,it,vi} from "vitest";
import {act,fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {ReplyComposer,type UserInput} from "./chat-composer";

const props={shopId:"store",shopName:"演示店",storageKey:"draft-A",hasThread:false,getLocation:()=>({draftId:"A"}),onSend:vi.fn(async()=>true)};
const processor = { id: "a".repeat(64) };
const question = { id: "问1", questionIds: ["first"], questions: ["客流如何？"], choices: [[]],
  choiceIds: [[]], multiSelect: [false], expiresAt: "2027-01-01T00:00:00.000Z" };
const photo=()=>new File(["picture"],"门头.png",{type:"image/png"});
const pdf=()=>new File(["doc"],"账单.pdf",{type:"application/pdf"});
const received=(name:string)=>Response.json({item:{id:"ref-"+name,title:name,mime:name.endsWith(".png")?"image/png":"application/pdf",url:"/private/"+name}});
function paste(input:HTMLElement,files:File[],text=""){
  return fireEvent.paste(input,{clipboardData:{files,items:files.map(file=>({kind:"file",getAsFile:()=>file})),getData:()=>text}});
}
afterEach(()=>{sessionStorage.clear();vi.unstubAllGlobals();props.onSend.mockClear();});

it("恢复草稿与更新处理方不会触发发送，提交时只附上可见清单中的图片",
  /** 同名不同版本按清单序号发送，文档不得进入图片集合。 */
  async (): Promise<void> => {
    const files = [
      { id: "front", title: "现场.jpg", version: 1, mime: "image/jpeg" },
      { id: "table", title: "数据.csv", version: 1, mime: "text/csv" },
      { id: "side", title: "现场.jpg", version: 2 },
    ];
    sessionStorage.setItem(props.storageKey, JSON.stringify({
      text: "对比两个入口", includeStore: true, references: files,
    }));
    const restored = render(<ReplyComposer {...props} processor={processor}/>);
    expect(screen.getByRole("textbox")).toHaveValue("对比两个入口");
    expect(screen.getAllByRole("button", { name: "预览 现场.jpg" })).toHaveLength(2);
    expect(restored.container.innerHTML).not.toMatch(/图片将发送给|a{64}/);
    restored.rerender(<ReplyComposer {...props} processor={{ id: "b".repeat(64) }}/>);
    expect(restored.container.innerHTML).not.toMatch(/图片将发送给|[ab]{64}/);
    expect(screen.getAllByRole("button", { name: "预览 现场.jpg" })).toHaveLength(2);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await waitFor(
      /** 清单中的表格保留原序号，图片单独按可见顺序提交。 */
      (): void => expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
        imageFileIds: ["front", "side"], workspaceFileIds: ["front", "table", "side"], evidenceScope: "store",
      })),
    );
  },
);

it("处理方不可用时，键盘和推荐问题都不能带图发送，移除图片后可发文字",
  /** 避免一边显示图片一边悄悄退回只分析文字。 */
  async (): Promise<void> => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(received("门头.png")));
    render(<>
      <ReplyComposer {...props} formId="compose"/>
      <button type="submit" form="compose" name="prompt" value="怎么改善？">推荐问题</button>
    </>);
    const box = screen.getByRole("textbox");
    paste(box, [photo()], "门头如何？");
    const remove = await screen.findByRole("button", { name: "移除 门头.png" });
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法分析图片，请刷新页面或移除图片。");
    expect(screen.getByRole("button", { name: "发送经营问题" })).toBeDisabled();
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "推荐问题" }));
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.click(remove);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({ message: "门头如何？" }));
    expect(JSON.stringify(props.onSend.mock.calls)).not.toMatch(/imageFileIds|workspaceFileIds|门头.png/);
  },
);

it("普通粘贴保留原生文本，图文混合替换选区，重复的剪贴板表示只上传一次，发送稳定引用",
  /** 验证从剪贴板选入本轮的附件只在上传成功后提交。 */
  async (): Promise<void> => {
  let finish!:(response:Response)=>void;
  const request=vi.fn<typeof fetch>().mockReturnValue(new Promise(resolve=>{finish=resolve;}));
  vi.stubGlobal("fetch",request);render(<ReplyComposer {...props} processor={processor}/>);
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
  finish(received("门头.png"));await screen.findByRole("button",{name:"移除 门头.png"});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await waitFor(
    /** 粘贴的图文沿用本店数据，图片随提交一起发出。 */
    (): void => expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      message: "原有图明", workspaceFileIds: ["ref-门头.png"], imageFileIds: ["ref-门头.png"], evidenceScope: "store",
    })),
  );
});

it("图片上传失败不会误发，重试完成后可直接发送单张图片",
  /** 从相册添加的图片使用重试后返回的文件编号，只在经营者主动提交时交给模型。 */
  async (): Promise<void> => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "上传失败" }, { status: 503 }))
      .mockResolvedValueOnce(received("门头.png"));
    vi.stubGlobal("fetch", request);
    render(<ReplyComposer {...props} processor={processor}/>);
    expect(screen.getByLabelText("选择门店照片文件")).toHaveAttribute("multiple");
    fireEvent.change(screen.getByLabelText("选择门店照片文件"), { target: { files: [photo()] } });
    const retry = await screen.findByRole("button", { name: "重试上传 门头.png" });
    expect(screen.getByRole("button", { name: "发送经营问题" })).toBeDisabled();
    fireEvent.click(retry);
    await screen.findByRole("button", { name: "移除 门头.png" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      attachmentsOnly: true, workspaceFileIds: ["ref-门头.png"], imageFileIds: ["ref-门头.png"],
    }));
  },
);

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
  render(<ReplyComposer {...props} processor={processor}/>);
  paste(screen.getByRole("textbox"),[photo(),pdf()]);
  await waitFor(()=>expect(pending).toHaveLength(2));
  pending[1](received("账单.pdf"));await screen.findByRole("button",{name:"移除 账单.pdf"});
  const tray=screen.getByRole("group",{name:"本轮所选资料"});
  expect(within(tray).getByRole("button",{name:"取消上传 门头.png"}).compareDocumentPosition(
    within(tray).getByRole("link",{name:"账单.pdf"}))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  pending[0](received("门头.png"));await screen.findByRole("button",{name:"移除 门头.png"});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await waitFor(
    /** 仅上传附件也沿用默认范围，仍按用户选择顺序传递版本编号。 */
    (): void => expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({
      message:"请查看本次所附资料。", attachmentsOnly:true, evidenceScope:"store", workspaceFileIds:["ref-门头.png","ref-账单.pdf"],
      imageFileIds:["ref-门头.png"],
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

it("从设备依次添加图片和文件保留本轮入口、原话和图片",
  /** 追加文档不会让之前上传的图片从分析清单中丢失。 */
  async (): Promise<void> => {
    const pin = { lat: 30, lng: 110, label: "东侧入口", source: "manual" as const, crs: "wgs84" as const };
    const captureText = "东门施工";
    const send = vi.fn<(input: UserInput) => Promise<boolean>>().mockResolvedValue(true);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(received("门头.png"))
      .mockResolvedValueOnce(received("账单.pdf")));
    render(<ReplyComposer {...props} sessionId="orders" onSend={send} rejected={{ pin, captureText }}
      processor={processor}/>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "东门施工期间客流如何？" } });
    fireEvent.change(screen.getByLabelText("选择本机资料文件"), { target: { files: [photo()] } });
    await screen.findByRole("button", { name: "移除 门头.png" });
    fireEvent.change(screen.getByLabelText("选择本机资料文件"), { target: { files: [pdf()] } });
    await screen.findByRole("button", { name: "移除 账单.pdf" });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      message: "东门施工期间客流如何？", workspaceFileIds: ["ref-门头.png", "ref-账单.pdf"], evidenceScope: "store", captureText,
      location: { label: pin.label, latitude: 30, longitude: 110 }, imageFileIds: ["ref-门头.png"],
    }));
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
