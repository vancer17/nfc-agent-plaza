/** B1 浏览器的幂等回执、断线恢复和显式停止行为。 */
import {afterEach,expect,it,vi} from "vitest";
import type { ClientRun } from "@/domain/b1/chat";
import {acceptRun,PendingReceipt,requestRunStop,watchRun,type Submission} from "./run-client";

const run:ClientRun={runId:"t1",sessionId:"s1",requestId:"r1",question:"请看门头",status:"running",evidenceScope:"store"};
const submission:Submission={requestId:run.requestId};
const payload=JSON.stringify({message:run.question,evidenceScope:run.evidenceScope});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

it("服务返回 503 后先查原编号，无在途任务时保留编辑机会，不循环提交",
  /** 受理失败后仅查询原编号，避免重复生成。 */
  async (): Promise<void> => {
  const network=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({error:"配置不可用"},{status:503}))
    .mockResolvedValueOnce(Response.json({run:null}));
  vi.stubGlobal("fetch",network);
  await expect(acceptRun("/runs",submission,payload,new AbortController().signal,vi.fn())).rejects.toThrow("诊断服务暂时不可用");
  expect(network.mock.calls.map(([url])=>url)).toEqual(["/runs","/runs?requestId=r1"]);
});

it("回执和查询同时不可用时暂停，手动重连用原请求编号找回结果",
  /** 用有限退避等待回执，恢复时只读原运行。 */
  async (): Promise<void> => {
  vi.useFakeTimers();
  const network=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({}, {status:503}));
  vi.stubGlobal("fetch",network);
  const result=expect(acceptRun("/runs",submission,payload,new AbortController().signal,vi.fn())).rejects.toBeInstanceOf(PendingReceipt);
  await vi.runAllTimersAsync();
  await result;
  network.mockResolvedValueOnce(Response.json({run}));
  expect(await acceptRun("/runs",submission,undefined,new AbortController().signal,vi.fn())).toEqual(run);
  expect(network.mock.calls.filter(([,options])=>options?.method==="POST")).toHaveLength(1);
  expect(network.mock.calls.at(-1)?.[0]).toBe("/runs?requestId=r1");
});

it("受理回执丢失后先用原请求编号核对，同一问题只提交一次",
  /** 验证首次提交的请求编号用于后续对账。 */
  async (): Promise<void> => {
  const network=vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("disconnected"))
    .mockResolvedValueOnce(Response.json({run}));
  vi.stubGlobal("fetch",network);
  const notice=vi.fn();
  expect(await acceptRun("/runs",submission,payload,new AbortController().signal,notice)).toEqual(run);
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

it("跨店受理回执重查和停止请求保留授权范围键",
  /** 恢复和停止都保留服务端签发的跨店范围键。 */
  async (): Promise<void> => {
  const network=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({run})).mockResolvedValueOnce(Response.json({ok:true}));
  vi.stubGlobal("fetch",network);
  const path="/api/merchant/diagnosis/chat/runs";
  await acceptRun(path+"?scopeKey=group",submission,undefined,new AbortController().signal,vi.fn());
  await requestRunStop(path+"?scopeKey=group","t1");
  expect(network.mock.calls.map(([url])=>url)).toEqual([
    path+"?scopeKey=group&requestId=r1",path+"/t1?scopeKey=group"]);
});

/** 仅构造网络层事件，帧校验和游标推进均经过真实客户端。 */
function stream(body: string): Response {
  return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

it.each([
  'data: {"type":"done","text":"没有编号"}',
  'id: 9007199254740992\ndata: {"type":"done","text":"溢出"}',
  'id: 1\nid: 2\ndata: {"type":"done","text":"重复编号"}',
  'id: 1\ndata: {',
  'id: 1\ndata: {"type":"unknown","text":"未授权事件"}',
  'id: 1\ndata: {"type":"source","source":{"id":"s"}}',
  'id: 1\ndata: {"type":"source","source":{"id":"s","name":"表","summary":"记录","stage":"unknown"}}',
  'id: 1\ndata: {"type":"source","source":{"id":"s","name":"表","summary":"记录","fileId":"other&id=1"}}',
  'id: 1\ndata: {"type":"source","source":{"id":"s","name":"表","summary":"记录","url":"https://example.org"}}',
  'id: 1\ndata: {"type":"source","source":{"id":"s","name":"表","summary":"记录","details":["1","2","3","4","5","6","7","8","9"]}}',
  'id: 1\ndata: {"type":"session","sessionId":"other"}',
  'id: 1\ndata: {"type":"clarification","id":"c","text":"补充","expiresAt":"2026-01-01T00:00:00Z","questionIds":["q"],"questions":["时段"],"choices":[["午市"]],"choiceIds":[[]],"multiSelect":[false]}',
])("拒绝坏帧和串入的会话，不展示后续终态 %#",
  /** 任何不完整的业务帧均须停止自动续读，避免跳过关键状态。 */
  async (frame: string): Promise<void> => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(stream(frame + '\n\nid: 2\ndata: {"type":"done","text":"越过坏帧"}\n\n'));
    vi.stubGlobal("fetch", request);
    const apply = vi.fn();
    await expect(watchRun("/runs", run, new AbortController().signal, apply, vi.fn())).rejects.toThrow("重新连接");
    expect(request).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  },
);

it("提前结束或乱序到达的终态不能越过缺失内容，连续补齐后才完成",
  /** 心跳、重复帧和未封口的帧都不得推进恢复位置。 */
  async (): Promise<void> => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(stream(': ping\n\nid: 1\ndata: {"type":"delta","text":"上周"}\n\nid: 3\ndata: {"type":"done","text":"过早结束"}\n\n'))
      .mockResolvedValueOnce(stream('id: 1\ndata: {"type":"delta","text":"上周"}\n\nid: 2\ndata: {"type":"delta","text":"有记录"}'))
      .mockResolvedValueOnce(stream('id: 2\ndata: {"type":"delta","text":"有记录"}\n\nid: 3\ndata: {"type":"done","text":"已完成"}\n\n'));
    vi.stubGlobal("fetch", request);
    const apply = vi.fn();
    await watchRun("/runs", run, new AbortController().signal, apply, vi.fn());
    expect(request.mock.calls[1][0]).toBe("/runs/t1/events?after=1");
    expect(request.mock.calls[2][0]).toBe("/runs/t1/events?after=1");
    expect(apply.mock.calls).toEqual([
      [{type:"delta",text:"上周"},1], [{type:"delta",text:"有记录"},2], [{type:"done",text:"已完成"},3],
    ]);
  },
);

it("长诊断多次恢复后可以继续订阅，每次只接收上次进度之后的事件",
  /** 用稳定的长连接隔开多次短暂断线，确认总时长和累计断线次数都不会截断正常回合。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    let sequence = 0;
    const request = vi.fn<typeof fetch>().mockImplementation(
      /** 先建立连接，三十秒后才收到一条新进度，再模拟连接关闭。 */
      async (): Promise<Response> => new Response(new ReadableStream({
        /** 以测试时钟模拟网络耗时，最后一段连接返回终态。 */
        start(controller: ReadableStreamDefaultController<Uint8Array>): void {
          setTimeout(
            /** 各次连接均推送下一条真实格式的业务帧。 */
            (): void => {
              const event = ++sequence === 7 ? { type: "done", text: "完成" } : { type: "delta", text: "核对中" };
              controller.enqueue(new TextEncoder().encode("id: " + sequence + "\ndata: " + JSON.stringify(event) + "\n\n"));
              controller.close();
            }, 30_000,
          );
        },
      }), { headers: { "Content-Type": "text/event-stream" } }),
    );
    vi.stubGlobal("fetch", request);
    const apply = vi.fn();
    const result = watchRun("/runs", run, new AbortController().signal, apply, vi.fn());
    await vi.runAllTimersAsync();
    await result;
    expect(request.mock.calls.at(-1)?.[0]).toBe("/runs/t1/events?after=6");
    expect(apply).toHaveBeenLastCalledWith({ type: "done", text: "完成" }, 7);
  },
);

it("多次提前断流后停止自动续读，即使每次都有新进度也不会无限重试",
  /** 整个恢复预算内仅能重读原业务运行。 */
  async (): Promise<void> => {
    let seq = 0;
    const request = vi.fn<typeof fetch>().mockImplementation(
      /** 每次重连给出一帧后立即断流。 */
      async (): Promise<Response> => stream('id: ' + (++seq) + '\ndata: {"type":"delta","text":"部分"}\n\n'),
    );
    vi.stubGlobal("fetch", request);
    await expect(watchRun("/runs", run, new AbortController().signal, vi.fn(), vi.fn())).rejects.toThrow("连接多次中断");
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls.at(-1)?.[0]).toBe("/runs/t1/events?after=3");
  },
);

it("恢复时查无回执也不会重发，返回另一轮编号时拒绝接入",
  /** 无论回执是否有效，页面恢复都只允许读取。 */
  async (): Promise<void> => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ run: null }))
      .mockResolvedValueOnce(Response.json({ run: { ...run, runId: "other" } }));
    vi.stubGlobal("fetch", request);
    const saved = { requestId: run.requestId, runId: run.runId };
    await expect(acceptRun("/runs", saved, undefined, new AbortController().signal, vi.fn())).rejects.toThrow("已不可用");
    await expect(acceptRun("/runs", saved, undefined, new AbortController().signal, vi.fn())).rejects.toThrow("重新连接");
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe("/runs?requestId=r1");
      expect(init?.method ?? "GET").toBe("GET");
    }
  },
);
