/** B1 附件上传与业务追问按草稿和稳定编号绑定。 */
import {afterEach,expect,it,vi} from "vitest";
import {act,fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {ReplyComposer} from "./chat-composer";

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
  await waitFor(()=>expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({message:"原有图明",workspaceFileIds:["ref-门头.png"]})));
});

it("澄清附件失败逐项重试，切换草稿不会串入迟到回执，同一原件沿用上传标识",
  /** 上传失败重试和草稿恢复使用同一业务编号，旧回执不串入其它问题。 */
  async (): Promise<void> => {
  const pending:Array<(r:Response)=>void>=[];
  const request=vi.fn<typeof fetch>().mockImplementation(()=>new Promise(resolve=>pending.push(resolve)));
  vi.stubGlobal("fetch",request);
  const qa=question;
  const page=render(<ReplyComposer {...props} question={qa}/>);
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
  render(<ReplyComposer {...props} question={qa}/>);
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
  await waitFor(()=>expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({message:"请查看本次所附资料。",attachmentsOnly:true,workspaceFileIds:["ref-门头.png","ref-账单.pdf"]})));
});

it("澄清草稿中按实际顺序预览图片，移除仅影响本次附件",
  /** 核对带文字的追问草稿可以预览并单独移除选中文件。 */
  async (): Promise<void> => {
  const refs=[{id:"a",title:"门头.png",mime:"image/png",url:"/current/a"},{id:"b",title:"店内.png",mime:"image/png",url:"/current/b"}];
  sessionStorage.setItem(props.storageKey,JSON.stringify({references:refs,responses:[{questionId:"first",choiceIds:[],text:"入口在西侧"}]}));
  render(<ReplyComposer {...props} question={question}/>);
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
