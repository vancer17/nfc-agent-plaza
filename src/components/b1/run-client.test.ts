import {afterEach,expect,it,vi} from "vitest";
import {acceptRun,PendingReceipt,requestRunStop,watchRun,type ClientRun,type Submission} from "./run-client";

const run:ClientRun={runId:"t1",sessionId:"s1",requestId:"r1",question:"请看门头",status:"running"};
const submission:Submission={requestId:run.requestId,payload:JSON.stringify({message:run.question}),hasFile:false};
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

it("服务返回 503 后先查原编号，无在途任务时保留编辑机会，不循环提交",async()=>{
  const network=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({error:"配置不可用"},{status:503}))
    .mockResolvedValueOnce(Response.json({run:null}));
  vi.stubGlobal("fetch",network);
  await expect(acceptRun("/runs",submission,undefined,new AbortController().signal,vi.fn())).rejects.toThrow("诊断服务暂时不可用");
  expect(network.mock.calls.map(([url])=>url)).toEqual(["/runs","/runs?requestId=r1"]);
});

it("回执和查询同时不可用时暂停，手动重连用原请求编号找回结果",async()=>{
  vi.useFakeTimers();
  const network=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({}, {status:503}));
  vi.stubGlobal("fetch",network);
  const result=expect(acceptRun("/runs",submission,undefined,new AbortController().signal,vi.fn())).rejects.toBeInstanceOf(PendingReceipt);
  await vi.runAllTimersAsync();
  await result;
  network.mockResolvedValueOnce(Response.json({run}));
  expect(await acceptRun("/runs",submission,undefined,new AbortController().signal,vi.fn(),true)).toEqual(run);
  expect(network.mock.calls.filter(([,options])=>options?.method==="POST")).toHaveLength(1);
  expect(network.mock.calls.at(-1)?.[0]).toBe("/runs?requestId=r1");
});

it("受理回执丢失后先用原请求编号核对，同一问题只提交一次",async()=>{
  const network=vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("disconnected"))
    .mockResolvedValueOnce(Response.json({run}));
  vi.stubGlobal("fetch",network);
  const notice=vi.fn();
  expect(await acceptRun("/runs",submission,undefined,new AbortController().signal,notice)).toEqual(run);
  expect(network.mock.calls.map(([url,options])=>[String(url),options?.method??"GET"])).toEqual([
    ["/runs","POST"],["/runs?requestId=r1","GET"]]);
  expect(new Headers(network.mock.calls[0][1]?.headers).get("X-B1-Request-Id")).toBe("r1");
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("是否已受理"));
});
it("退回另一页只结束订阅，显式停止才发送 DELETE",async()=>{
  const controller=new AbortController();
  const network=vi.fn<typeof fetch>().mockImplementation((_url,opts)=>new Promise((_resolve,reject)=>{
    opts?.signal?.addEventListener("abort",()=>reject(new DOMException("Aborted","AbortError")),{once:true});
  }));
  vi.stubGlobal("fetch",network);
  const watching=watchRun("/runs",run,controller.signal,vi.fn(),vi.fn());
  controller.abort();
  await expect(watching).rejects.toThrow();
  expect(network).toHaveBeenCalledTimes(1);
  expect(network.mock.calls[0][0]).toBe("/runs/t1/events?after=0");
  network.mockResolvedValueOnce(Response.json({run}));
  await requestRunStop("/runs","t1");
  expect(network).toHaveBeenLastCalledWith("/runs/t1",expect.objectContaining({method:"DELETE"}));
});

it("跨店受理回执重查和停止请求保留授权范围键",async()=>{
  const network=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({run})).mockResolvedValueOnce(Response.json({ok:true}));
  vi.stubGlobal("fetch",network);
  const path="/api/merchant/diagnosis/chat/runs";
  await acceptRun(path+"?scopeKey=group",submission,undefined,new AbortController().signal,vi.fn(),true);
  await requestRunStop(path+"?scopeKey=group","t1");
  expect(network.mock.calls.map(([url])=>url)).toEqual([
    path+"?scopeKey=group&requestId=r1",path+"/t1?scopeKey=group"]);
});
