/** 断线后重新打开资料面板，用原请求核对笔记的真实保存结果。 */
import {afterEach,expect,it,vi} from "vitest";
import {fireEvent,render,screen,waitFor} from "@testing-library/react";
import {FileSpace} from "./file-space";

afterEach(()=>{vi.unstubAllGlobals();sessionStorage.clear();});

it("经营笔记处理中防止重复提交，失败重开重放同一请求，确认发布后显示成功",async()=>{
  let finish!:(r:Response)=>void;
  const request=vi.fn<typeof fetch>().mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}))
    .mockResolvedValueOnce(Response.json({note:null}))
    .mockResolvedValueOnce(Response.json({note:{id:"note",workspaceFileId:"asset"}}));
  vi.stubGlobal("fetch",request);
  const props={endpoint:"/api/shop/a/diagnosis",request:{mode:"note" as const,sessionId:"thread",turnId:"round",question:"预约改期后算履约"},onClose:vi.fn()};
  const page=render(<FileSpace {...props}/>);
  fireEvent.click(screen.getByRole("button",{name:"保存到本店"}));
  expect(screen.getByRole("button",{name:"正在整理笔记…"})).toBeDisabled();
  finish(Response.json({error:"经营笔记服务暂时不可用。"},{status:503}));
  await screen.findByRole("alert");expect(screen.queryByText("已保存到本店经营笔记")).toBeNull();
  page.unmount();render(<FileSpace {...props}/>);
  fireEvent.click(screen.getByRole("button",{name:"保存到本店"}));
  await waitFor(()=>expect(screen.getByRole("alert")).toHaveTextContent("未收到已保存的笔记版本"));
  fireEvent.click(screen.getByRole("button",{name:"保存到本店"}));await screen.findByText("已保存到本店经营笔记");
  const calls=request.mock.calls.map(([,opt])=>JSON.parse(String(opt?.body)));
  expect(calls[0]).toEqual(calls[1]);expect(calls[0]).toEqual(calls[2]);
});

it("回看检索过的笔记时区分明确引用，固定版本并显示当时的来源原话",async()=>{
  const item={id:"asset",title:"预约口径",kind:"note",scope:"shop",mime:"text/markdown",size:22,version:2,updatedAt:"2026-09-14",sourceIds:[],sourceNoteId:"abc",url:"/file",downloadUrl:"/download"};
  const read=vi.fn<typeof fetch>().mockImplementation(async input=>{
    const url=new URL(String(input),"http://example.org");
    if(url.pathname.endsWith("/notes"))return Response.json({note:{id:"abc",body:"保留预约口径",revision:2,sources:[{text:"这是当时的原话",sessionId:"earlier",turnId:"before",at:null}]}});
    if(url.searchParams.has("id"))return Response.json({item});
    return Response.json({items:[],sourceIds:[],inputIds:[],openedIds:["asset"],recalledIds:["asset"]});
  });
  vi.stubGlobal("fetch",read);
  render(<FileSpace endpoint="/shop/diagnosis" request={{mode:"sources",sessionId:"thread",turnId:"current"}} onClose={vi.fn()}/>);
  await screen.findByRole("heading",{name:"本轮检索的经营笔记"});
  expect(screen.queryByRole("heading",{name:"引用资料"})).toBeNull();
  expect(screen.queryByRole("heading",{name:"工具已读取"})).toBeNull();
  fireEvent.click(await screen.findByRole("button",{name:"预约口径 · v2"}));
  await screen.findByText("保留预约口径");
  fireEvent.click(screen.getByText("查看来源原话（1）"));
  expect(screen.getByRole("link",{name:"打开来源会话"}).getAttribute("href")).toContain("sessionId=earlier#b1-turn-before");
  expect(read.mock.calls.some(([url])=>String(url).includes("notes?id=abc&revision=2"))).toBe(true);
});
