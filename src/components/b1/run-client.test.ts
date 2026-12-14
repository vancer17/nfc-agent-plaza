import {afterEach,expect,it,vi} from "vitest";
import {acceptRun,requestRunStop,watchRun,type ClientRun,type Submission} from "./run-client";

const run:ClientRun={runId:"t1",sessionId:"s1",requestId:"r1",question:"请看门头",status:"running"};
const submission:Submission={requestId:run.requestId,payload:JSON.stringify({message:run.question}),hasFile:false};
afterEach(()=>vi.unstubAllGlobals());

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