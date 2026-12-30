/** 覆盖正常浏览器对话入口的业务追问、续聊、错误和清除会话，使用可控的 SSE 响应。 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DiagnosisChat } from "./chat";
import { FileSpace } from "./file-space";
import {SpaceContext,type SpaceRequest} from "./space-context";
import { uploadWorkspaceFile } from "./workspace-upload";
import type { HistoryDetail, HistoryExchange } from "@/domain/b1/history";
import type { NoteProposal } from "@/domain/b1/operating-note";
import type { ChatEvent, ChatReport, ChatSource, Clarification, ClientRun, FieldEvidence } from "@/domain/b1/chat";

const needsDialog = typeof HTMLDialogElement.prototype.showModal !== "function";
beforeAll(
  /** jsdom 缺少原生模态 API。这里只替代开关，真实焦点与遮罩由浏览器验收。 */
  (): void => {
    if (!needsDialog) return;
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true,
        /** 显示菜单内容。 */
        value(this: HTMLDialogElement): void { this.open = true; },
      },
      close: { configurable: true,
        /** 关闭菜单后恢复隐藏状态。 */
        value(this: HTMLDialogElement): void { this.open = false; },
      },
    });
  },
);
afterAll(
  /** 恢复当前测试环境原有的对话框能力。 */
  (): void => {
    if (!needsDialog) return;
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  },
);

/** 从输入框的加号菜单打开资料空间。 */
function chooseFiles(): void {
  fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
  fireEvent.click(screen.getByRole("button", { name: "添加资料空间文件" }));
}

/** 运行时已展开，历史或完成后通过同一分析过程入口核对来源。 */
async function openSources(count: number): Promise<void> {
  const title = await screen.findByText("资料来源（" + count + "）");
  const panel = title.closest("details");
  const summary = panel?.querySelector("summary");
  if (!panel || !summary) throw Error("未找到本轮公开分析过程");
  if (!panel.open) fireEvent.click(summary);
  expect(title).toBeVisible();
}

const fetchMock = vi.fn<typeof fetch>();
const starterMock = vi.fn<typeof fetch>();
const processor = { id: "9".repeat(64) };
const props = { shopId: "test-store", shopName: "问答验收店", period: "week" as const, asOf: "2026-12-08T04:00:00.000Z", location: null, enabled: true, processor };
/** 构造带稳定编号的测试题目。 */
function clarification(id: string, questions: string[], choices: string[][] = [], multiSelect: boolean[] = []): Clarification {
  const value: Clarification = {
    id, expiresAt: new Date(Date.now() + 3600_000).toISOString(), questions, questionIds: [],
    choices: [], choiceIds: [], multiSelect: [],
  };
  for (const index of questions.keys()) {
    const labels = choices[index] ?? [];
    value.questionIds.push("q" + (index + 1));
    value.choices.push(labels);
    value.multiSelect.push(multiSelect[index] ?? false);
    value.choiceIds.push(labels.map(
      /** 为各题分别生成与标签无关的选项编号。 */
      (_: string, option: number): string => "c" + (index + 1) + "-" + (option + 1),
    ));
  }
  return value;
}

const receipts = new WeakMap<Response, ChatEvent[]>();
/** 构造跨 UTF-8 字符和 CRLF 的流式响应，序号只随传输帧发送。 */
function response(...events: (ChatEvent & { sequence?: number })[]): Response {
  let frames = "";
  let sessionId = "s";
  for (const [index, event] of events.entries()) {
    const { sequence, ...data } = event;
    if (event.type === "session") sessionId = event.sessionId;
    frames += "id: " + (sequence ?? index + 1) + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";
  }
  const bytes = new TextEncoder().encode(frames);
  const result = new Response(new ReadableStream({
    /** 拆分真实字节以覆盖多字节中文边界。 */
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset,offset + 7));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream", "X-Test-Session": sessionId } });
  receipts.set(result, events);
  return result;
}

/** 创建可由交互测试控制进度及结束时机的正常订阅。 */
function liveStream(sessionId: string): { send: (event: ChatEvent) => void; close: () => void } {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let sequence = 0;
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
    /** 保存测试控制器，供后续发出有序事件。 */
    start(controller: ReadableStreamDefaultController<Uint8Array>): void { stream = controller; },
  }), { headers: { "Content-Type": "text/event-stream", "X-Test-Session": sessionId } }));
  return {
    /** 发送一个完整业务帧。 */
    send(event: ChatEvent): void {
      stream.enqueue(new TextEncoder().encode("id: " + (++sequence) + "\ndata: " + JSON.stringify(event) + "\n\n"));
    },
    /** 结束测试服务端流。 */
    close(): void { stream.close(); },
  };
}

const continuation = vi.fn<(after: number) => Response>();
const histories = new Map<string, HistoryDetail>();
const runs = new Map<string, ClientRun>();
const photos = new Map<string, string>();
/** 在模拟的服务端保留可见会话，浏览器清空存储后仍可经历史恢复。 */
function saveHistory(run: ClientRun, events: ChatEvent[]): void {
  const session: HistoryDetail = histories.get(run.sessionId) ?? {
    id: run.sessionId, title: run.question, period: "week", asOf: props.asOf, updatedAt: props.asOf,
    kind: "diagnosis", status: "running", turns: [],
  };
  const turn: HistoryExchange = {
    runId: run.runId, requestId: run.requestId, question: run.question, evidenceScope: run.evidenceScope,
    workspaceFileIds: run.workspaceFileIds,
    answer: "", progress: [],
  };
  for (const event of events) {
    if (event.type === "delta") turn.answer += event.text;
    if (event.type === "done") {
      turn.answer = event.text;
      turn.turnId = event.turnId;
      turn.report = event.report;
      session.status = "done";
    }
    if (event.type === "source") (turn.sources ??= []).push(event.source);
    if (event.type === "error") {
      turn.answer = event.partialText ?? turn.answer;
      turn.turnId = event.turnId;
      turn.report = event.report;
      turn.error = event.text;
      turn.errorCode = event.code;
      session.status = "interrupted";
    }
    if (event.type === "clarification") {
      turn.answer = event.text;
      turn.clarification = {
        id: event.id, expiresAt: event.expiresAt, questions: event.questions, questionIds: event.questionIds,
        choices: event.choices, choiceIds: event.choiceIds, multiSelect: event.multiSelect,
      };
      session.status = "waiting";
    }
  }
  session.turns.push(turn);
  histories.set(run.sessionId, session);
}
beforeEach(
  /** 每例独立模拟受理、订阅、历史和文件引用。 */
  (): void => {
  sessionStorage.clear();histories.clear();runs.clear();photos.clear();window.history.replaceState({},"","/agents/operation-diagnosis");
  const streams=new Map<string,Response>();
  continuation.mockReset();
  starterMock.mockReset().mockImplementation(
    /** 对话测试从接口拿到固定的样本问题，组件自身不内置示例。 */
    async (input: RequestInfo | URL): Promise<Response> => Response.json({
      questions: String(input).includes("/shops/") ?
        ["最近实收有哪些变化？", "新办了几张卡？", "门口点位有变化吗？"] :
        ["各店本周经营表现如何？", "各店客流有哪些变化？", "哪些门店值得优先关注？"],
      pending: false,
    }),
  );
  vi.stubGlobal("fetch",
    /** 只替换服务端响应，页面和请求逻辑仍使用真实组件。 */
    async (input: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
    const url=new URL(String(input),window.location.href);
    if (url.pathname.endsWith("/chat/starters")) return starterMock(input, options);
    if(url.pathname.endsWith("/chat/runs")&&options?.method==="POST"){
      const stream=await fetchMock(input,options);
      if(!stream.ok)return stream;
      const runId="run-"+(streams.size+1);
      streams.set(runId,stream);
      const body = JSON.parse(String(options.body));
      const sessionId = stream.headers.get("X-Test-Session") ?? "s";
      const previous = body.clarificationId ? histories.get(sessionId)?.turns.at(-1) : undefined;
      const run: ClientRun = {
        runId, sessionId,
        requestId: new Headers(options.headers).get("X-B1-Request-Id") ?? "",
        status: "accepted", question: body.message, evidenceScope: body.evidenceScope,
        attachmentsOnly: body.attachmentsOnly, workspaceFileIds: body.workspaceFileIds, imageFileIds: body.imageFileIds,
        original: body.confirmedGoal ?? previous?.question,
      };
      runs.set(run.requestId, run);
      const events = receipts.get(stream);
      if (events) saveHistory(run, events);
      return Response.json(run, { status: 202 });
    }
    if (url.pathname.endsWith("/chat/runs")) {
      for (const run of runs.values()) {
        if (url.searchParams.get("requestId") === run.requestId || url.searchParams.get("sessionId") === run.sessionId) {
          return Response.json({ run });
        }
      }
      return fetchMock(input, options);
    }
    if(url.pathname.endsWith("/events")){
      const after=Number(url.searchParams.get("after"));
      const stream=streams.get(url.pathname.split("/").at(-2) ?? "");
      return !after && stream && !stream.bodyUsed ? stream : continuation(after);
    }
    if(url.pathname.includes("/diagnosis/") && !url.pathname.endsWith("/chat/history")){
      if (url.pathname.endsWith("/workspace") && url.searchParams.get("view") === "input-files") {
        const items = (url.searchParams.get("ids") ?? "").split(",").map(
          /** 模拟当前会话可见的已绑定版本，浏览器不应重复读取。 */
          (id: string): {id:string;version:number;title:string;mime:string;url:string} => ({
            id, version: 1, title: photos.get(id) ?? (id === "a" ? "预约.csv" : id + ".csv"),
            mime: photos.has(id) ? "image/jpeg" : "text/csv", url: "/preview/" + id,
          }),
        );
        return Response.json({ items });
      }
      return fetchMock(input,options);
    }
    const titles = url.searchParams.get("titles");
    if (titles) {
      const sessions = [];
      for (const key of titles.split(",")) {
        const item = histories.get(key);
        if (item) sessions.push({ id: key, title: item.title, titlePending: item.titlePending });
      }
      return Response.json({ sessions });
    }
    const id=url.searchParams.get("sessionId");
    if(!id)return Response.json({sessions:url.pathname.includes("/shops/another-store/") ? [] : [...histories.values()]});
    if(histories.has(id))return Response.json({session:histories.get(id)});
    return Response.json({}, {status:404});
  });
});
afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset(); });

const sampleQuestions = ["周末怎么排班？", "促销效果怎么衡量？", "哪些点位最忙？",
  "怎么安排店内活动？", "午市有几笔订单？", "这周有新反馈吗？"];

it("新诊断轮换推荐问题，主动换一批不重发请求、不触动草稿",
  /** 经营者可以直接点击这次看到的问句，发送时不携带另一批题目。 */
  async (): Promise<void> => {
    starterMock.mockImplementation(
      /** 相同的服务端缓存也应呈现不同的问题。 */
      async (): Promise<Response> => Response.json({ questions: sampleQuestions, pending: false }),
    );
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "new" }, { type: "done", text: "已核对。" }));
    render(<DiagnosisChat {...props}/>);
    await screen.findByRole("button", { name: sampleQuestions[0] });
    expect(screen.queryByRole("button", { name: sampleQuestions[3] })).toBeNull();
    expect(starterMock.mock.calls[0][0]).toBe("/api/merchant/shops/test-store/diagnosis/chat/starters");
    expect(starterMock.mock.calls[0][1]?.method).toBe("POST");
    expect(JSON.parse(String(starterMock.mock.calls[0][1]?.body))).toEqual({ period: "week", asOf: props.asOf, processorId: processor.id });
    fireEvent.click(screen.getByRole("button", { name: "新建诊断" }));
    await screen.findByRole("button", { name: sampleQuestions[3] });
    const input = screen.getByRole("textbox", { name: "想分析的经营问题" });
    fireEvent.change(input, { target: { value: "先打几个字" } });
    fireEvent.click(screen.getByRole("button", { name: "换一批推荐问题" }));
    expect(input).toHaveValue("先打几个字");
    expect(starterMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: sampleQuestions[1] }));
    await screen.findByText("已核对。");
    expect(screen.queryByRole("group", { name: "推荐问题" })).toBeNull();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).message).toBe(sampleQuestions[1]);
    expect(starterMock).toHaveBeenCalledTimes(2);
  },
);

it.each([true, false])("后台推荐就绪，是否正在操作为 %s",
  /** 只有空闲状态自动换题，输入和选择过程中不改变正在看的按钮。 */
  async (editing: boolean): Promise<void> => {
    starterMock.mockResolvedValueOnce(Response.json({ questions: sampleQuestions.slice(0, 3), pending: true }))
      .mockResolvedValueOnce(Response.json({ questions: sampleQuestions.slice(3), pending: false }));
    render(<DiagnosisChat {...props} period="lastWeek"/>);
    await screen.findByRole("button", { name: sampleQuestions[0] });
    expect(JSON.parse(String(starterMock.mock.calls[0][1]?.body))).toEqual({ period: "lastWeek", asOf: props.asOf, processorId: processor.id });
    const input = screen.getByRole("textbox");
    if (editing) {
      fireEvent.change(input, { target: { value: "想问下昨天" } });
      fireEvent.click(await screen.findByRole("button", { name: "换一批推荐问题" }, { timeout: 3000 }));
      expect(input).toHaveValue("想问下昨天");
    }
    await screen.findByRole("button", { name: sampleQuestions[3] }, { timeout: 3000 });
    expect(screen.queryByRole("button", { name: sampleQuestions[0] })).toBeNull();
    expect(screen.queryByRole("button", { name: "换一批推荐问题" })).toBeNull();
    expect(starterMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("推荐请求随门店切换取消，旧范围迟到结果不会出现在新范围",
  /** 第一家门店的请求在切换后才返回。 */
  async (): Promise<void> => {
    const late = Promise.withResolvers<Response>();
    starterMock.mockReturnValueOnce(late.promise);
    const first = render(<DiagnosisChat {...props}/>);
    await waitFor(
      /** 等待旧请求真正发出。 */
      (): void => { expect(starterMock).toHaveBeenCalledOnce(); },
    );
    first.unmount();
    expect(starterMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    history.replaceState({}, "", "/agents/operation-diagnosis?shop=another-store");
    render(<DiagnosisChat {...props} shopId="another-store"/>);
    await screen.findByRole("button", { name: "最近实收有哪些变化？" });
    await act(
      /** 模拟服务端在取消后才发回内容。 */
      async (): Promise<void> => { late.resolve(Response.json({ questions: sampleQuestions, pending: false })); },
    );
    expect(screen.queryByRole("button", { name: sampleQuestions[0] })).toBeNull();
    expect(starterMock.mock.calls[1][0]).toBe("/api/merchant/shops/another-store/diagnosis/chat/starters");
  },
);

it("推荐失败仍可提问，首轮答复后自动标题同时更新侧栏和顶栏",
  /** 标题晚于答复到达，只刷新标题，不重建输入框、草稿或对话。 */
  async (): Promise<void> => {
    starterMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const id = "automatic", original = "帮我复盘一下这周的促销活动";
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: id }, { type: "done", text: "本周活动已核对。" }));
    render(<DiagnosisChat {...props}/>);
    const input = await screen.findByRole("textbox");
    await waitFor(
      /** 确认服务端已经拒绝推荐请求。 */
      (): void => { expect(starterMock).toHaveBeenCalledOnce(); },
    );
    expect(screen.queryByRole("alert")).toBeNull();
    histories.set(id, { id, kind: "diagnosis", status: "running", title: original, titlePending: true,
      period: "week", asOf: props.asOf, updatedAt: props.asOf, turns: [] });
    fireEvent.change(input, { target: { value: original } });
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await screen.findByText("本周活动已核对。");
    const followup = await screen.findByRole("textbox");
    fireEvent.change(followup, { target: { value: "再看下退款" } });
    const session = histories.get(id);
    if (!session) throw new Error("缺少首轮的服务端记录");
    histories.set(id, { ...session, title: "本周促销复盘", titlePending: false });
    expect(await screen.findByTitle("本周促销复盘", {}, { timeout: 3000 })).toBeVisible();
    expect(screen.getAllByText("本周促销复盘")).toHaveLength(2);
    expect(screen.getByRole("textbox")).toBe(followup);
    expect(followup).toHaveValue("再看下退款");
    expect(screen.getByLabelText("店主消息")).toHaveTextContent(original);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(starterMock).toHaveBeenCalledOnce();
  },
);

it("回答多个问题后接续同一门店会话，最终 Markdown 表格与历史可恢复",
  /** 核验单选与自由文本分别绑定正确的题目，并可通过历史继续查看结果。 */
  async (): Promise<void> => {
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-1"},
    {type:"progress",kind:"stage",text:"已读取门店经营数据"}, {type:"clarification",text:"请补充观察范围。",
      ...clarification("both",["哪个时段？","是否有进店人数记录？"],[["午市","晚市"],[]])}));
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-1"},
    {type:"delta",text:"正在整理"}, {type:"done",text:"| 时段 | 观察 |\n|---|---|\n| 午市 | 客流记录缺失 |"}));
  const page = render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  await screen.findByRole("textbox",{name:"哪个时段？"});
  fireEvent.click(screen.getByRole("button",{name:"午市"}));
  fireEvent.change(screen.getByRole("textbox",{name:"是否有进店人数记录？"}),{target:{value:"暂不清楚"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  expect(await screen.findByRole("table")).toHaveTextContent("午市");
  const bubbles=screen.getAllByLabelText("店主消息");
  expect(bubbles.at(-1)).toHaveTextContent("午市");
  expect(bubbles.at(-1)).not.toHaveTextContent("哪个时段");
  expect(screen.getByText("是否有进店人数记录？")).toBeVisible();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
    sessionId:"session-1",period:"week",asOf:props.asOf,responses:[{questionId:"q1",choiceIds:["c1-1"],text:""},{questionId:"q2",choiceIds:[],text:"暂不清楚"}]});
  page.unmount();
  render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("table")).toHaveTextContent("客流记录缺失");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("中途断流从游标接回同一轮，不重发问题，禁用试点的门店没有提交入口",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-2"}, {type:"delta",text:"部分文字"}));
  continuation.mockImplementationOnce(()=>response(
    {type:"delta",text:"部分文字",sequence:2},
    {type:"done",text:"跨断线完整结果",sequence:3}));
  const page=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  expect(await screen.findByText("跨断线完整结果")).toBeVisible();
  expect(continuation).toHaveBeenCalledWith(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
  page.unmount();
  history.replaceState({},"","/agents/operation-diagnosis?shop=another-store");
  render(<DiagnosisChat {...props} shopId="another-store" enabled={false}/>);
  expect(await screen.findByRole("textbox")).toBeDisabled();
  expect(screen.queryByText("部分文字")).toBeNull();
});

it("未开通诊断时保留资料入口和草稿，仅清理当前门店实验续传键",
  /** 旧提交载荷即使格式完整也不重发，其他门店和新协议的续传键均保留。 */
  async (): Promise<void> => {
  const key="b1:run:v1:"+props.shopId+":new:existing";
  sessionStorage.setItem(key,JSON.stringify({requestId:"prior",payload:'{"message":"历史草稿"}'}));
  const modern = "b1:run:v2:" + props.shopId + ":new:existing";
  sessionStorage.setItem(modern, JSON.stringify({ requestId: "business" }));
  sessionStorage.setItem("b1:run:v1:other:new:existing", "other");
  sessionStorage.setItem("b1:composer:v2:" + props.shopId + ":new:existing:message", "未发出的资料");
  history.replaceState({},"","?draft=existing");
  const open=vi.fn(),register=vi.fn();
  const app=render(<SpaceContext.Provider value={{open,register}}>
    <DiagnosisChat {...props} enabled={false}/>
  </SpaceContext.Provider>);
  expect(await screen.findByRole("heading",{name:"今天想聊聊店里的什么事？"})).toBeVisible();
  const input=screen.getByRole("textbox",{name:"想分析的经营问题"});
  expect(input).toBeDisabled();
  expect(screen.getByRole("button",{name:"发送经营问题"})).toBeDisabled();
  expect(screen.getByRole("button",{name:"添加资料"})).toBeDisabled();
  expect(app.container.querySelector('input[type="file"]')).toBeNull();
  fireEvent.keyDown(input,{key:"Enter"});
  fireEvent.paste(input,{clipboardData:{files:[new File(["a"],"a.txt")]}});
  expect(screen.queryByRole("button", { name: "查看经营依据" })).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"新建诊断"}));
  expect(new URL(location.href).searchParams.get("draft")).not.toBe("existing");
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(sessionStorage.getItem(modern)).toContain("business");
  expect(sessionStorage.getItem("b1:run:v1:other:new:existing")).toBe("other");
  expect(sessionStorage.getItem("b1:composer:v2:" + props.shopId + ":new:existing:message")).toBe("未发出的资料");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
});

it("同一草稿的实验键不影响业务请求确认和续读",
  /** 实验键与真实回执共存时，只按真实业务编号查询，不执行任一旧提交。 */
  async (): Promise<void> => {
    history.replaceState({}, "", "?draft=existing");
    const run: ClientRun = {
      requestId: "business", sessionId: "known", runId: "active", question: "周末客流有变化吗？",
      status: "accepted", evidenceScope: "store",
    };
    runs.set(run.requestId, run);
    const suffix = props.shopId + ":new:existing";
    sessionStorage.setItem("b1:run:v1:" + suffix, JSON.stringify({ requestId: "prior", payload: "旧提交" }));
    sessionStorage.setItem("b1:run:v2:" + suffix, JSON.stringify({ requestId: run.requestId }));
    continuation.mockReturnValueOnce(response({ type: "session", sessionId: run.sessionId },
      { type: "done", text: "本周末到店人数有变化。" }));
    render(<DiagnosisChat {...props}/>);
    expect(await screen.findByText("本周末到店人数有变化。")).toBeVisible();
    expect(screen.getAllByLabelText("店主消息")).toHaveLength(1);
    expect(screen.getByLabelText("店主消息")).toHaveTextContent(run.question);
    expect(continuation).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("b1:run:v1:" + suffix)).toBeNull();
    expect(sessionStorage.getItem("b1:run:v2:" + suffix)).toBeNull();
  },
);

it("无模型时仍按授权恢复历史，旧客流链接不覆盖前一次会话和统计时段",async()=>{
  const id="prior",key="b1:last-session:v2:"+props.shopId;
  histories.set(id,{id,kind:"diagnosis",status:"done",title:"午市",period:"lastWeek",asOf:props.asOf,updatedAt:props.asOf,
    turns:[{question:"午市",answer:"上周有交易",progress:[]}]});
  sessionStorage.setItem(key,id);
  history.replaceState({},"","?period=week#b1-traffic");
  const changed=vi.fn();
  const page=render(<DiagnosisChat {...props} enabled={false} onActiveSessionChange={changed}/>);
  expect(await screen.findByRole("textbox")).toBeDisabled();
  expect(location.hash).toBe("#b1-traffic");
  expect(new URL(location.href).searchParams.get("period")).toBe("week");
  expect(sessionStorage.getItem(key)).toBe(id);
  expect(changed).not.toHaveBeenCalled();
  page.unmount();
  history.replaceState({},"","/agents/operation-diagnosis");
  render(<DiagnosisChat {...props} enabled={false}/>);
  await screen.findByText("上周有交易");
  expect(screen.getByRole("textbox")).toBeDisabled();
  expect(new URL(location.href).searchParams.get("sessionId")).toBe(id);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("首次提问已受理但模型不可用，草稿跟随会话，刷新后可编辑重发",async()=>{
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"retry-run"},
    {type:"error",text:"诊断服务暂时不可用，请稍后重试。"}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"retry-run"},{type:"done",text:"已恢复。"}));
  const page=render(<DiagnosisChat {...props}/>);
  fireEvent.change(await screen.findByRole("textbox"),{target:{value:"本周客流"}});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await screen.findByText("诊断服务暂时不可用，请稍后重试。");
  expect(screen.getByRole("textbox")).toHaveValue("本周客流");
  page.unmount();
  render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("textbox")).toHaveValue("本周客流");
  expect(fetchMock).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole("textbox"),{target:{value:"本周客流怎么样？"}});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));
  await screen.findByText("已恢复。");
  expect(screen.getByRole("textbox")).toHaveValue("");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({sessionId:"retry-run",message:"本周客流怎么样？"});
});

it("推荐问题被拒绝后回填输入区，服务端确认未受理前不重复提问",async()=>{
  fetchMock.mockResolvedValueOnce(Response.json({error:"暂不可用"},{status:503}))
    .mockResolvedValueOnce(Response.json({run:null}));
  render(<DiagnosisChat {...props}/>);
  const prompt="门口点位有变化吗？";
  fireEvent.click(await screen.findByRole("button",{name:prompt}));
  await screen.findByText("诊断服务暂时不可用，请稍后重试。");
  expect(screen.getByRole("textbox")).toHaveValue(prompt);
  expect(fetchMock.mock.calls.map(([,options])=>options?.method||"GET")).toEqual(["POST","GET"]);
});

it("返回带经营依据锚点的历史时切换会话，恢复指定时段",async()=>{
  const id="prior",changed=vi.fn(),select=vi.fn();
  histories.set(id,{id,kind:"diagnosis",status:"done",title:"午市",period:"lastWeek",asOf:props.asOf,updatedAt:props.asOf,
    turns:[{question:"午市",answer:"上周有交易",progress:[]}]});
  history.replaceState({},"","?draft=start");
  render(<DiagnosisChat {...props} onActiveSessionChange={changed} onSelectWindow={select}/>);
  await screen.findByRole("textbox");
  history.replaceState({},"","?shop="+props.shopId+"&sessionId="+id+"#b1-traffic");
  fireEvent(window,new PopStateEvent("popstate"));
  await screen.findByText("上周有交易");
  expect(changed).toHaveBeenCalledWith(id);
  expect(select).toHaveBeenLastCalledWith("lastWeek",props.asOf);
  expect(location.hash).toBe("#b1-traffic");
});

it("复选保留选项与自填答案，未绑定轮次的旧会话文件不能回源",
  /** 同一题同时提交多选与补充文字，验证旧链接只能显示标签。 */
  async (): Promise<void> => {
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"native-3"},
    {type:"clarification",text:"请补充观察。",...clarification("check",["哪些时段？","还有其他情况吗？"],[["午市","晚市"],[]],[true,false])}));
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"native-3"},
    {type:"done",text:"[下载明细](#artifact:data/processed/%E9%97%A8%E5%BA%97.csv) · [结果](#artifact:result.yaml) · [无效引用](#artifact:../config)"}));
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  fireEvent.click(await screen.findByRole("checkbox",{name:"午市"}));
  fireEvent.click(screen.getByRole("checkbox",{name:"晚市"}));
  fireEvent.change(screen.getByRole("textbox",{name:"哪些时段？"}),{target:{value:"周末更明显"}});
  fireEvent.change(screen.getByRole("textbox",{name:"还有其他情况吗？"}),{target:{value:"附近施工"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  await waitFor(()=>expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toBeVisible());
  expect(screen.queryByText("历史附件")).toBeNull();
  expect(screen.getByText("结果")).toBeVisible();
  expect(screen.queryByRole("link",{name:"下载明细"})).toBeNull();
  expect(screen.getByText("无效引用")).toBeVisible();
  expect(screen.queryByRole("link",{name:"无效引用"})).toBeNull();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
    responses:[{questionId:"q1",choiceIds:["c1-1","c1-2"],text:"周末更明显"},{questionId:"q2",choiceIds:[],text:"附近施工"}]});
});

it("生成和完成期间仅折叠公开进度，最终正文替换增量文案",
  /** 从增量到最终答复不清空正文，只有明确的错误提示单独展示。 */
  async (): Promise<void> => {
  const stream = liveStream("s");
  const frame = stream.send;
  const {container}=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  await act(
    /** 展示服务端发出的首段进度和回答。 */
    async (): Promise<void> => {
    frame({type:"session",sessionId:"s"});
    frame({type:"progress",kind:"stage",text:"核对两期已支付订单"});
    frame({type:"delta",text:"我将检查两期订单覆盖。"});
  });
  expect((await screen.findByText("核对两期已支付订单")).closest("details")).toHaveAttribute("open");
  expect(screen.getAllByText("核对两期已支付订单")).toHaveLength(1);
  const draft=await screen.findByText("我将检查两期订单覆盖。");
  expect(draft.closest("details")).toBeNull();
  fireEvent.click(screen.getByText("正在分析"));
  expect(draft).toBeVisible();
  const body = draft.parentElement;
  await act(
    /** 进度更新不会删除增量文本。 */
    async (): Promise<void> => frame({ type: "progress", kind: "stage", text: "整理诊断" }),
  );
  await screen.findByText("整理诊断");
  expect(draft).toBeVisible();
  const text = "11-23~11-29 与 11-30~12-06。~~已作废~~";
  await act(
    /** 服务端完整答案替换增量草稿。 */
    async (): Promise<void> => frame({ type: "answer", turnId: "t", text }),
  );
  await screen.findByText("已作废");
  expect(body).toHaveTextContent("11-23~11-29 与 11-30~12-06。已作废");
  expect(body).not.toHaveTextContent("我将检查两期订单覆盖。");
  await act(
    /** 完成事件携带同一份正式结果。 */
    async (): Promise<void> => { frame({ type: "done", turnId: "t", text }); stream.close(); },
  );
  expect(screen.getByText("核对两期已支付订单").closest("details")).not.toHaveAttribute("open");
  expect(body).toBeVisible();
  expect(container.querySelectorAll("del")).toHaveLength(1);
  expect(container.querySelector("del")).toHaveTextContent("已作废");
});
it("连续工具执行合并为默认折叠组，阶段状态独立保留",
  /** 按照服务端显式的进度类型分组，完成后默认收起。 */
  async (): Promise<void> => {
  const stream = liveStream("grouped");
  const frame = stream.send;
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  await act(
    /** 连续业务工具只展示公开的进度描述。 */
    async (): Promise<void> => {
    frame({type:"session",sessionId:"grouped"});
    frame({type:"progress",kind:"stage",text:"经营诊断已开始"});
    frame({type:"progress",kind:"tool",text:"正在查询门店数据"});
    frame({type:"progress",kind:"tool",text:"正在核对分析结果"});
    frame({type:"progress",kind:"tool",text:"正在查询门店数据"});
    frame({type:"progress",kind:"stage",text:"正在整理经营报告"});
    frame({type:"progress",kind:"tool",text:"正在整理经营报告"});
  });
  expect(await screen.findByText("经营诊断已开始")).toBeVisible();
  await screen.findByText("正在执行 1 个分析步骤");
  const first=screen.getByText("已执行 3 个分析步骤").closest("details")!;
  expect(first).not.toHaveAttribute("open");
  expect(first).toHaveTextContent("正在查询门店数据");
  expect(first).toHaveTextContent("正在核对分析结果");
  const active=screen.getByText("正在执行 1 个分析步骤").closest("details")!;
  expect(active).not.toHaveAttribute("open");
  await act(async()=>{
    frame({type:"done",text:"完整结论"});
    stream.close();
  });
  expect(screen.getByText("分析过程").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByText("已执行 3 个分析步骤").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByText("已执行 1 个分析步骤").closest("details")).not.toHaveAttribute("open");
});
it("长回合按页核对全部步骤与依据，翻页后的增量消息保留阅读位置",
  /** 跨过旧调用和来源上限，验证新引用只更新已有条目，资源不足时已完成的报告仍可查看。 */
  async (): Promise<void> => {
    const stream = liveStream("many");
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    await act(
      /** 末页含有受限来源，首屏也需要提醒。 */
      async (): Promise<void> => {
        for (let i = 1; i <= 29; i++) {
          stream.send({ type: "progress", kind: "tool", text: "核对订单 " + i });
          stream.send({ type: "source", source: {
            id: String(i), name: "经营记录", summary: "第 " + i + " 周", stage: "read", truncated: i === 29,
          } });
        }
      },
    );
    fireEvent.click(await screen.findByText("正在执行 29 个分析步骤"));
    await screen.findByText("资料来源（29）");
    expect(screen.getByText("核对订单 29")).toBeVisible();
    expect(screen.queryByText("核对订单 1")).toBeNull();
    const steps = within(screen.getByRole("navigation", { name: "分析步骤分页" }));
    fireEvent.click(steps.getByText("上一页"));
    expect(screen.getByText("核对订单 24")).toBeVisible();
    fireEvent.click(steps.getByRole("button", { name: "首页" }));
    expect(screen.getByText("核对订单 1")).toBeVisible();
    expect(screen.getByText("部分资料受限")).toBeVisible();
    await openSources(29);
    expect(screen.getByText("第 1 周")).toBeVisible();
    expect(screen.queryByText("第 29 周")).toBeNull();
    const pager = within(screen.getByRole("navigation", { name: "本轮依据分页" }));
    fireEvent.click(pager.getByText("下一页"));
    expect(screen.getByText("第 9 周")).toBeVisible();
    fireEvent.click(pager.getByRole("button", { name: "末页" }));
    expect(screen.getByText("第 29 周")).toBeVisible();
    await act(
      /** 同一依据升级为显式引用，随后继续分析。 */
      async (): Promise<void> => {
        stream.send({ type: "source", source: { id: "29", name: "经营记录", summary: "第 29 周", stage: "cited" } });
        stream.send({ type: "progress", kind: "tool", text: "核对第三十周" });
        stream.send({ type: "delta", text: "已核对前二十九周。" });
      },
    );
    await screen.findByText("正在执行 30 个分析步骤");
    expect(screen.getByText("核对订单 1")).toBeVisible();
    expect(screen.getByText("资料来源（29）")).toBeVisible();
    expect(screen.getByText("已引用")).toBeVisible();
    expect(screen.queryByText("部分资料受限")).toBeNull();
    await act(
      /** 正文未完成时单独交付已核实的报告。 */
      async (): Promise<void> => {
        stream.send({ type: "error", text: "额度不足，请核对现有结果后继续。", turnId: "t",
          report: { title: "订单汇总", html: true, excel: false } });
        stream.close();
      },
    );
    expect(screen.getByRole("alert")).toHaveTextContent("额度不足");
    expect(screen.getByText("已核对前二十九周。")).toBeVisible();
    expect(screen.getByRole("button", { name: "查看图文报告：订单汇总" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "想分析的经营问题" })).toBeEnabled();
    await openSources(29);
    fireEvent.click(pager.getByRole("button", { name: "首页" }));
    expect(screen.getByText("第 1 周")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);

it("自然语言补数恢复原值，按业务追问继续分析",
  /** 刷新页面后根据题目编号恢复草稿并提交选项与文字。 */
  async (): Promise<void> => {
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"session-3"},
    {type:"clarification",text:"还需要同口径的预约数。",...clarification("call-1",["你能提供哪项？"],[["预约","取消"]])}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"session-3"},{type:"done",text:"预约从 8 笔变成 0 笔。"}));
  const first=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  fireEvent.click(await screen.findByRole("button",{name:"预约"}));
  fireEvent.change(screen.getByRole("textbox",{name:"你能提供哪项？"}),{target:{value:"上期 8 笔，本期 0 笔，仅限周末"}});
  expect(screen.queryByRole("button",{name:"补充经营数据"})).toBeNull();
  first.unmount();render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("textbox",{name:"你能提供哪项？"})).toHaveValue("上期 8 笔，本期 0 笔，仅限周末");
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));await screen.findByText("预约从 8 笔变成 0 笔。");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({clarificationId:"call-1",responses:[{questionId:"q1",choiceIds:["c1-1"],text:"上期 8 笔，本期 0 笔，仅限周末"}]});
});
it("网络拒绝保留待答资料，用户可明确跳过同一个追问",
  /** 未受理的回答保留原草稿，主动跳过单独提交。 */
  async (): Promise<void> => {
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"retry"},{type:"clarification",text:"请提供同期数据。",...clarification("c2",["有订单吗？"])}))
    .mockResolvedValueOnce(Response.json({error:"待答问题正在就绪"},{status:409}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"retry"},{type:"done",text:"本次没有取得可比订单。"}));
  render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  fireEvent.change(await screen.findByRole("textbox",{name:"有订单吗？"}),{target:{value:"约 18 单"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));
  await screen.findByText("待答问题正在就绪");
  expect(screen.getByRole("textbox",{name:"有订单吗？"})).toHaveValue("约 18 单");
  fireEvent.click(screen.getByRole("button",{name:"本次跳过"}));
  await screen.findByText("本次没有取得可比订单。");
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({skip:true,clarificationId:"c2",sessionId:"retry"});
  const last=screen.getAllByLabelText("店主消息").at(-1)!;
  expect(within(last).getByText(/本次跳过/)).toBeVisible();
  expect(last).not.toHaveTextContent("有订单吗");
});
it("多文件引用随追问恢复，发送时保留真实问题和资料 ID",
  /** 恢复多份文件并核对选中的文件编号和回答内容。 */
  async (): Promise<void> => {
  const open=vi.fn<(request:SpaceRequest)=>void>();
  const app=<SpaceContext.Provider value={{open,register:()=>()=>{}}}><DiagnosisChat {...props}/></SpaceContext.Provider>;
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"files"},{type:"clarification",text:"有预约表吗？",...clarification("c3",["有预约表吗？"])}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"files"},{type:"done",text:"已对照两份资料。"}));
  const first=render(app);fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  await screen.findByRole("textbox",{name:"有预约表吗？"});chooseFiles();
  expect(open.mock.calls[0][0]).toMatchObject({mode:"pick",sessionId:"files"});
  act(()=>open.mock.calls[0][0].onChoose!([{id:"a",title:"预约.csv"},{id:"b",title:"变更说明.md"}]));
  first.unmount();render(app);
  expect(await screen.findByText("预约.csv")).toBeVisible();expect(screen.getByText("变更说明.md")).toBeVisible();
  expect(screen.queryByRole("radio")).toBeNull();
  fireEvent.change(screen.getByRole("textbox",{name:"有预约表吗？"}),{target:{value:"两份都有，请一起看"}});
  fireEvent.click(screen.getByRole("button",{name:"提交补充信息"}));await screen.findByText("已对照两份资料。");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({message:"两份都有，请一起看",clarificationId:"c3",workspaceFileIds:["a","b"],sessionId:"files",evidenceScope:"store"});
});

it("追问移除原件后只提交独立目标，受理前被拒仍可重试，受理后换草稿",
  /** 原题、选项与未提交的手填答案均含已移除文件的数字，不能自动带入新目标。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    const processor = { id: "b".repeat(64) };
    const pending = clarification("limit", ["当日营业额 27193 元？"], [["确认 27193 元"]]);
    histories.set("s", {
      id: "s", title: "核对营业额", period: "week", asOf: props.asOf, updatedAt: props.asOf, status: "waiting", kind: "diagnosis",
      turns: [{ question: "最近实收有哪些变化？", answer: "请核对。", progress: [], turnId: "initial",
        evidenceScope: "store", workspaceFileIds: ["old"], clarification: pending }],
    });
    window.history.replaceState({}, "", "?sessionId=s");
    fetchMock.mockResolvedValueOnce(Response.json({ error: "文件版本暂不可用。" }, { status: 409 }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "s" }, { type: "error", text: "分析中断。" }));
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}>
      <DiagnosisChat {...props} processor={processor}/>
    </SpaceContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "确认 27193 元" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "临时填报 27193" } });
    chooseFiles();
    const pick = open.mock.calls[0][0];
    expect(pick).toMatchObject({ sessionId: "s", draftId: expect.any(String) });
    act(
      /** 用另一份文件替换原件后须重新确认独立目标。 */
      (): void => pick.onChoose?.([{ id: "a", title: "预约.csv", version: 2 }]),
    );
    expect(screen.getByRole("button", { name: "提交补充信息" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "本次跳过" })).toBeNull();
    const goal = "按附件计算周末的预约笔数";
    fireEvent.change(screen.getByRole("textbox", { name: "确认本次分析目标" }), { target: { value: goal } });
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("文件版本暂不可用。");
    expect(screen.getByRole("textbox")).toHaveValue(goal);
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("分析中断。");
    expect(screen.getByRole("textbox", { name: "想分析的经营问题" })).toHaveValue(goal);
    expect(screen.queryByRole("radio")).toBeNull();
    const draft = screen.getByRole("group", { name: "本轮所选资料" });
    expect(within(draft).getByRole("link")).toHaveAttribute("href", expect.stringContaining("sessionId=s&id=a&format=preview"));
    chooseFiles();
    expect(open.mock.calls[1][0].draftId).not.toBe(pick.draftId);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, options] of fetchMock.mock.calls) {
      const body = String(options?.body);
      expect(JSON.parse(body)).toMatchObject({ sessionId: "s", processorId: processor.id, draftId: pick.draftId,
        clarificationId: "limit", evidenceScope: "store", message: goal, confirmedGoal: goal, workspaceFileIds: ["a"] });
      expect(body).not.toMatch(/27193|responses|location|supplement|captureText|最近实收有哪些变化/);
    }
  },
);

it("跳过只续用已获准的内容，处理方沿用可见配置",
  /** 跳过不附带新选文件、图片和填写过的答复。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    const processor = { id: "c".repeat(64) };
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "s" },
      { type: "clarification", text: "待补充", ...clarification("which", ["哪个渠道？"]) }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "s" }, { type: "done", text: "已按原问题回答。" }));
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}>
      <DiagnosisChat {...props} processor={processor}/>
    </SpaceContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "哪个渠道？" }), { target: { value: "待确认的渠道" } });
    chooseFiles();
    act(
      /** 保留尚未提交的新增附件，随后直接跳过本次追问。 */
      (): void => open.mock.calls[0][0].onChoose?.([{ id: "draft-photo", title: "门店.jpg", mime: "image/jpeg" }]),
    );
    expect(screen.getByRole("button", { name: "预览 门店.jpg" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "本次跳过" }));
    await screen.findByText("已按原问题回答。");
    const body = String(fetchMock.mock.calls[1][1]?.body);
    expect(JSON.parse(body)).toMatchObject({ skip: true, processorId: processor.id, evidenceScope: "store" });
    expect(body).not.toMatch(/待确认的渠道|draft-photo|workspaceFileIds|imageFileIds|location|supplement|responses/);
  },
);

it("本店追问附上三张图片即可一并发送，重选后仅提交保留的图片，停止时撤回",
  /** 验证资料空间、编辑框、原消息和受理接口看到的是同一组图片。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    const processor = { id: "a".repeat(64) };
    const first = crypto.randomUUID(), second = crypto.randomUUID(), third = crypto.randomUUID();
    photos.set(first, "门头.jpg");
    photos.set(second, "过道.jpg");
    photos.set(third, "柜台.jpg");
    histories.set("pictures", {
      id: "pictures", title: "评价任务进度", period: "week", asOf: props.asOf, updatedAt: props.asOf,
      status: "done", kind: "diagnosis", turns: [
        { question: "本周的评价提交情况？", answer: "已核对评价任务。", progress: [], turnId: "prior", evidenceScope: "store" },
      ],
    });
    window.history.replaceState({}, "", "?sessionId=pictures");
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "pictures" },
      { type: "done", text: "已查看三张现场照。" }));
    const stream = liveStream("pictures");
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}>
      <DiagnosisChat {...props} processor={processor}/>
    </SpaceContext.Provider>);
    await screen.findByText("已核对评价任务。");
    chooseFiles();
    act(
      /** 实际提交与浏览器所示的选入顺序保持一致。 */
      (): void => open.mock.calls[0][0].onChoose?.([
        { id: first, title: "门头.jpg", mime: "image/jpeg", version: 1 },
        { id: second, title: "过道.jpg", mime: "image/jpeg", version: 1 },
        { id: third, title: "柜台.jpg", mime: "image/jpeg", version: 1 },
      ]),
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /允许本问分析|不发送图片继续/ })).toBeNull();
    expect(screen.queryByText(/图片将发送给/)).toBeNull();
    expect(screen.getByRole("button", { name: "发送经营问题" })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
    const message = "店里有哪些可以改善的地方？";
    fireEvent.change(screen.getByRole("textbox"), { target: { value: message } });
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await screen.findByText("已查看三张现场照。");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent).toMatchObject({
      sessionId: "pictures", message, processorId: processor.id, evidenceScope: "store",
      workspaceFileIds: [first, second, third], imageFileIds: [first, second, third],
    });
    expect(screen.queryByRole("group", { name: "本轮所选资料" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "重新选择图片" }));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "移除 过道.jpg" }));
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(await screen.findByText(/停止后不再发送图片/)).toBeVisible();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
      attachmentsOnly: true, imageFileIds: [first, third], workspaceFileIds: [first, third],
      evidenceScope: "store", processorId: processor.id,
    });
    fireEvent.click(screen.getByRole("button", { name: "停止诊断" }));
    expect(fetchMock.mock.calls[2][1]?.method).toBe("DELETE");
    await act(
      /** 停止确认只结束当前运行，旧授权不得绑定到新输入框。 */
      async (): Promise<void> => {
        stream.send({ type: "error", code: "user_stopped", text: "已停止本轮诊断。" });
        stream.close();
      },
    );
    expect(await screen.findByText("已手动停止")).toBeVisible();
    expect(screen.queryByRole("group", { name: "本轮所选资料" })).toBeNull();
  },
);

it.each([false, true])("旧追问只预览自动继承的图片，主动重选后才附上画面，重选为 %s",
  /** 保留旧版待答问题所需的文件编号，已发送过的图片不会因续答文字而再次交给模型。 */
  async (reselect: boolean): Promise<void> => {
    const file = crypto.randomUUID();
    photos.set(file, "门头.jpg");
    histories.set("legacy", {
      id: "legacy", title: "旧问询", period: "week", asOf: props.asOf, updatedAt: props.asOf,
      status: "waiting", kind: "diagnosis", turns: [{
        question: "看看门口", answer: "还需要确认入口位置。", progress: [], turnId: "prior", evidenceScope: "store",
        workspaceFileIds: [file], clarification: clarification("entrance", ["入口在哪边？"]),
      }],
    });
    window.history.replaceState({}, "", "?sessionId=legacy");
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "legacy" }, { type: "done", text: "已核对入口。" }));
    render(<DiagnosisChat {...props}/>);
    const draft = within(await screen.findByRole("group", { name: "本轮所选资料" }));
    expect(draft.getByText(/仅预览/)).toBeVisible();
    expect(screen.getByRole("button", { name: "提交补充信息" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "东侧" } });
    if (reselect) {
      fireEvent.click(screen.getByRole("button", { name: "重新选择图片" }));
      expect(draft.queryByText(/仅预览/)).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("已核对入口。");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent).toMatchObject({ message: "东侧", workspaceFileIds: [file], clarificationId: "entrance" });
    if (reselect) expect(sent.imageFileIds).toEqual([file]);
    else expect(sent).not.toHaveProperty("imageFileIds");
  },
);

it("已送达的图片与明确引用独立，完整正文和归档报告刷新后各自可读",
  /** 模拟用户可见的消息快照与独立报告，测试未授权、发送未知和已引用状态。 */
  async (): Promise<void> => {
    const sessionId = crypto.randomUUID(), turnId = crypto.randomUUID();
    const report: ChatReport = { title: "本周营业额", html: true, excel: true, summary: "本周已核对营业额。" };
    const answer = "第二张图的过道略窄。\n\n午间营业额最高，建议先调整午间排队路线。";
    const first: ChatSource = { id: "first", name: "所选资料", fileName: "门头.jpg", stage: "provided",
      imageStatus: "preview", summary: "仅供预览，本问未获图片发送许可。" };
    const second: ChatSource = { id: "second", name: "所选资料", fileName: "过道.jpg", stage: "cited",
      imageStatus: "sent", summary: "已发送给主模型。" };
    const unknown: ChatSource = { id: "third", name: "所选资料", fileName: "柜台.jpg", stage: "provided",
      imageStatus: "unknown", summary: "已尝试发送，送达结果未知。" };
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId },
      { type: "source", source: first }, { type: "source", source: second }, { type: "source", source: unknown },
      { type: "delta", text: "第二张图" }, { type: "answer", text: answer, turnId },
      { type: "done", text: answer, turnId, report }));
    const page = render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    /** 两次展示读取同一份业务回执，展开摘要与依据不应请求模型。 */
    async function verify(): Promise<void> {
      expect(await screen.findByText("第二张图的过道略窄。")).toBeVisible();
      expect(screen.getByText("午间营业额最高，建议先调整午间排队路线。")).toBeVisible();
      const card = within(screen.getByRole("region", { name: "本轮经营报告" }));
      const summary = card.getByText("查看报告摘要");
      expect(summary.closest("details")).not.toHaveAttribute("open");
      fireEvent.click(summary);
      expect(card.getByText("本周已核对营业额。")).toBeVisible();
      await openSources(3);
      expect(screen.getByText(/这张图片仅供预览，未随本问发送/)).toBeVisible();
      expect(screen.getByText(second.summary)).toBeVisible();
      expect(screen.getByText(unknown.summary)).toBeVisible();
      expect(screen.getAllByText("已引用")).toHaveLength(1);
      expect(screen.queryByText("已读取")).toBeNull();
    }
    await verify();
    page.unmount();
    sessionStorage.clear();
    window.history.replaceState({}, "", "?sessionId=" + sessionId);
    render(<DiagnosisChat {...props}/>);
    await verify();
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);

it("正文缺失时标明答复未完成，已生成的报告仍可单独下载",
  /** 错误终态不能用报告摘要填充正文。 */
  async (): Promise<void> => {
    const report: ChatReport = { title: "经营回顾", summary: "这是报告摘要。", html: true, excel: false };
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "unfinished" },
      { type: "error", code: "answer_missing", text: "本轮答复未完成。", report, turnId: "registered" }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("答复未完成");
    expect(screen.getByText("这是报告摘要。").closest("details")).not.toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "报告下载选项" }));
    expect(screen.getByRole("link", { name: "下载 PDF" })).toHaveAttribute("href", expect.stringContaining("turnId=registered"));
  },
);

it("续答已受理后执行失败时普通草稿可编辑原问题和补充内容",
  /** 服务端已消费的追问不再重提，失败结果须让经营者主动决定是否重发。 */
  async (): Promise<void> => {
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "s" },
      { type: "clarification", text: "待补充", ...clarification("channel", ["哪个渠道？"]) }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "s" }, { type: "error", text: "执行未完成。" }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "哪个渠道？" }), { target: { value: "线上" } });
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("执行未完成。");
    expect(screen.getByRole("textbox", { name: "想分析的经营问题" })).toHaveValue("最近实收有哪些变化？\n线上");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  },
);
it.each([false,true])("跳过补充后长回答及历史默认完整可见，跨门店=%s",
  /** 分别在单店与跨店核对跳过后的完整回答及历史。 */
  async (all: boolean): Promise<void> => {
  const app=all?<DiagnosisChat allScopeKey="owner-set-1" processor={processor} shopName="所有门店" enabled period="week" asOf={props.asOf} location={null}/>:<DiagnosisChat {...props}/>;
  const title="近期经营核查：目前可读取的记录只有片段式的店内画面观测";
  const evidence="可核对的记录来自匿名入口访问。".repeat(26);
  const finalText="**"+title+"**\n\n### 记录覆盖\n\n"+evidence+"\n\n| 时段 | 覆盖 |\n| --- | --- |\n| 周末 | 暂缺 |\n\n- 建议核对同口径记录。";
  const prompt=all?"各店本周经营表现如何？":"最近实收有哪些变化？";
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"skip-long"},{type:"clarification",text:"有两期客流吗？",...clarification("q",["有两期客流吗？"])}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"skip-long"},{type:"progress",kind:"stage",text:"查阅资料"},{type:"done",text:finalText}));
  /** 在实时结果和重新读取的业务记录中核对相同正文。 */
  async function check(): Promise<void> {
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByText("展开分析依据")).toBeNull();
    expect(screen.getByText(evidence)).toBeVisible();
    expect(screen.getByRole("table")).toHaveTextContent("周末暂缺");
    expect(screen.getByText("建议核对同口径记录。")).toBeVisible();
    expect(screen.getByText("查阅资料").closest("details")).not.toHaveAttribute("open");
  }
  const first=render(app);
  fireEvent.click(await screen.findByRole("button",{name:prompt}));
  fireEvent.click(await screen.findByRole("button",{name:"本次跳过"}));
  await check();
  first.unmount();
  sessionStorage.clear();
  histories.set("skip-long",{id:"skip-long",title:prompt,period:"week",asOf:props.asOf,updatedAt:props.asOf,kind:"diagnosis",status:"done",
    turns:[{question:"本次跳过，按已有资料继续。",answer:finalText,progress:[{kind:"stage",text:"查阅资料"}],skipped:true}]});
  render(app);
  await check();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([undefined,"可确认两期客流记录均不完整。"])("真实中断保留部分回答并独立显示错误，服务端快照=%s",async partialText=>{
  const draft="可确认两期客流",error="本次回答中断，请重试。";
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"partial"},{type:"delta",text:draft},{type:"error",text:error,partialText}));
  const first=render(<DiagnosisChat {...props}/>);
  fireEvent.click(await screen.findByRole("button",{name:"最近实收有哪些变化？"}));
  expect(await screen.findByRole("alert")).toHaveTextContent(error);
  expect(screen.getByText(partialText??draft)).toBeVisible();
  first.unmount();
  render(<DiagnosisChat {...props}/>);
  expect(await screen.findByRole("alert")).toHaveTextContent(error);
  expect(screen.getByText(partialText??draft)).toBeVisible();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("从历史打开原会话，跨周期切换不取消追问，切换与刷新均保留独立的草稿",
  /** 验证切换和刷新不会混用不同会话的追问草稿。 */
  async (): Promise<void> => {
  const prior={id:"session-a",title:"上周堂食变化",period:"lastWeek",asOf:props.asOf,updatedAt:props.asOf,
    kind:"diagnosis",status:"waiting",turns:[{question:"上周堂食变化",answer:"请提供客流。",progress:[],
      clarification:clarification("pending-a",["两期客流是多少？"])}]} as const;
  const other={id:"session-b",title:"这周销售额",period:"week",asOf:props.asOf,updatedAt:props.asOf,
    kind:"diagnosis",status:"done",turns:[{question:"这周销售额",answer:"店主填报 800 元。",progress:[]}]} as const;
  histories.set(prior.id,JSON.parse(JSON.stringify(prior)));histories.set(other.id,JSON.parse(JSON.stringify(other)));
  window.history.replaceState({},"","?sessionId=session-a");
  const change=vi.fn();
  const page=render(<DiagnosisChat {...props} onSelectWindow={change}/>);
  fireEvent.change(await screen.findByRole("textbox",{name:"两期客流是多少？"}),{target:{value:"上期 480 人"}});
  fireEvent.click(screen.getByTitle("这周销售额"));
  expect(await screen.findByText("店主填报 800 元。")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox",{name:"想分析的经营问题"}),{target:{value:"这周的草稿"}});
  fireEvent.click(screen.getByTitle("上周堂食变化"));
  expect(await screen.findByRole("textbox",{name:"两期客流是多少？"})).toHaveValue("上期 480 人");
  expect(change).toHaveBeenLastCalledWith("lastWeek",props.asOf);
  expect(new URL(location.href).searchParams.get("sessionId")).toBe("session-a");
  const before=Date.now();
  fireEvent.click(screen.getByRole("button",{name:"新建诊断"}));
  const fresh=new URL(location.href).searchParams;
  expect(fresh.get("period")).toBe("week");
  expect(Date.parse(fresh.get("asOf")!)).toBeGreaterThanOrEqual(before);
  expect(change).toHaveBeenLastCalledWith("week",fresh.get("asOf"));
  expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toHaveValue("");
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle("这周销售额")); await screen.findByText("店主填报 800 元。");
  page.unmount();render(<DiagnosisChat {...props}/>);
  await screen.findByText("店主填报 800 元。");
  expect(screen.getByRole("textbox",{name:"想分析的经营问题"})).toHaveValue("这周的草稿");
});

it("新会话管理与选择资料共用草稿 UUID，移除附件不会更改可见范围",async()=>{
  const open=vi.fn<(request:SpaceRequest)=>void>();fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"new"},{type:"done",text:"已查阅预约表。"}));
  render(<SpaceContext.Provider value={{open,register:()=>()=>{}}}><DiagnosisChat {...props}/></SpaceContext.Provider>);
  await screen.findByRole("textbox",{name:"想分析的经营问题"});fireEvent.click(screen.getByRole("button",{name:"资料空间"}));chooseFiles();
  expect(open.mock.calls[0][0].draftId).toEqual(open.mock.calls[1][0].draftId);
  act(()=>open.mock.calls[1][0].onChoose!([{id:"a",title:"预约.csv"},{id:"b",title:"退款.csv"}]));
  fireEvent.click(screen.getByRole("button",{name:"移除 退款.csv"}));
  fireEvent.change(screen.getByRole("textbox",{name:"想分析的经营问题"}),{target:{value:"分析周末预约"}});
  fireEvent.click(screen.getByRole("button",{name:"发送经营问题"}));await screen.findByText("已查阅预约表。");
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({message:"分析周末预约",draftId:open.mock.calls[0][0].draftId,workspaceFileIds:["a"]});
});

it("资料空间明确保留的文件即使尚未提问也能从当前标签页恢复",
  /** 仅浏览不代表选择或发送，保存成功才保留原会话的资料草稿号。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    const app = <SpaceContext.Provider value={{ open, register: vi.fn() }}><DiagnosisChat {...props}/></SpaceContext.Provider>;
    const page = render(app);
    fireEvent.click(await screen.findByRole("button", { name: "资料空间" }));
    const original = open.mock.calls[0][0];
    fetchMock.mockResolvedValueOnce(Response.json({ item: { id: "a", title: "已保存.csv", version: 1 } }));
    await uploadWorkspaceFile("/diagnosis/workspace", original, new File(["a"], "已保存.csv"), "once",
      "session", undefined, "retain");
    page.unmount();
    history.replaceState({}, "", "/agents/operation-diagnosis");
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}>
      <DiagnosisChat {...props} asOf="2026-12-09T04:00:00.000Z"/>
    </SpaceContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "资料空间" }));
    expect(open.mock.calls[1][0].draftId).toBe(original.draftId);
    expect(screen.queryByRole("group", { name: "本轮所选资料" })).toBeNull();
  },
);

it("选择面板保持打开时，在输入框移除的文件不会被原面板重新带回",
  /** 宽屏下资料面板和输入框均可编辑。仅提交两边都保留的旧文件和新选文件。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}><DiagnosisChat {...props}/></SpaceContext.Provider>);
    const a = { id: "a", title: "已移除.csv" }, b = { id: "b", title: "新增.csv" };
    await screen.findByRole("button", { name: "添加资料" });
    chooseFiles();
    act(
      /** 首次选入一份文件。 */
      (): void => open.mock.calls[0][0].onChoose?.([a]),
    );
    chooseFiles();
    fireEvent.click(screen.getByRole("button", { name: "移除 已移除.csv" }));
    act(
      /** 右侧面板快照中仍有旧文件。 */
      (): void => open.mock.calls[1][0].onChoose?.([a, b]),
    );
    expect(screen.queryByText(a.title)).toBeNull();
    expect(screen.getByText(b.title)).toBeVisible();
  },
);

it("运行服务可用时也不重发实验消息，过期的最近会话回到空白草稿",
  /** 当前授权列表没有旧会话时，保留用户自行选择当前会话的能力。 */
  async (): Promise<void> => {
    const key = "b1:run:v1:" + props.shopId + ":retired";
    sessionStorage.setItem(key, JSON.stringify({ requestId: "old", payload: "请记住东门施工" }));
    sessionStorage.setItem("b1:last-session:v2:" + props.shopId, "retired");
    render(<DiagnosisChat {...props}/>);
    expect(await screen.findByRole("textbox", { name: "想分析的经营问题" })).toHaveValue("");
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(new URL(location.href).searchParams.has("sessionId")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("追问答复未受理时原答复可编辑并再次提交",
  /** 尚未收到受理回执时保留待答问题，受理后不重复使用同一题。 */
  async (): Promise<void> => {
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "retry-accepted" },
      { type: "clarification", text: "请补数字", ...clarification("count", ["复核的订单数？"]) }))
      .mockResolvedValueOnce(Response.json({ error: "需要重新核对这份资料。" }, { status: 422 }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "retry-accepted" }, { type: "done", text: "复核完毕。" }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "复核的订单数？" }), { target: { value: "复核了三笔" } });
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("需要重新核对这份资料。");
    expect(await screen.findByRole("textbox", { name: "复核的订单数？" })).toHaveValue("复核了三笔");
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    expect(await screen.findByText("复核完毕。")).toBeVisible();
  },
);

it("恢复带附件的消息时只根据明确的展示标志隐藏占位，不按文字猜测",
  /** 验证用户输入与系统占位相同时，仍以服务端标志决定展示。 */
  async (): Promise<void> => {
  const question="请查看本次所附资料。", id="attachments-only";
  const base={question,answer:"已查看",progress:[],workspaceFileIds:["input"]};
  histories.set(id,{id,title:"附件消息",period:"week",asOf:props.asOf,updatedAt:props.asOf,kind:"diagnosis",status:"done",
    turns:[{...base,attachmentsOnly:true},{...base},{...base,attachmentsOnly:false}]});
  window.history.replaceState({},"","?sessionId="+id);
  render(<DiagnosisChat {...props}/>);
  const messages=await screen.findAllByLabelText("店主消息");
  expect(messages).toHaveLength(3);
  expect(within(messages[0]).queryByText(question)).toBeNull();
  expect(within(messages[1]).getByText(question)).toBeVisible();
  const attached=within(messages[2]).getByRole("group",{name:"本条消息的附件"});
  expect(attached.compareDocumentPosition(within(messages[2]).getByText(question))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([true,false])("跨店追问只提交文字，跳过为 %s，流式事件和本地续读保留同一范围",
  /** 核对跨店提交和跳过都绑定当前授权范围且不携带单店资料。 */
  async (skip: boolean): Promise<void> => {
  const requests:string[]=[];
  const fetchBefore=globalThis.fetch;
  vi.stubGlobal("fetch",(input:RequestInfo|URL,init?:RequestInit)=>{
    requests.push(String(input));
    return fetchBefore(input,init);
  });
  fetchMock.mockResolvedValueOnce(response({type:"session",sessionId:"group-7"},
    {type:"clarification",text:"请补充情况。",...clarification("question-1",["具体分析什么？"],[["评价","客流"]])}))
    .mockResolvedValueOnce(response({type:"session",sessionId:"group-7"},
      {type:"done",text:"[各店记录](#b1-data)",turnId:"turn-2"}));
  const {container}=render(<DiagnosisChat allScopeKey="owner-set-1" processor={processor} shopName="所有门店"
    enabled period="week" asOf={props.asOf} location={null}/>);
  const prompt="各店客流有哪些变化？";
  fireEvent.click(await screen.findByRole("button",{name:prompt}));
  const input=await screen.findByRole("textbox",{name:"具体分析什么？"});
  expect(container.querySelector('input[type="file"]')).toBeNull();
  fireEvent.paste(input,{clipboardData:{files:[new File(["case"],"case.txt")]}});
  fireEvent.click(screen.getByRole("button",{name:"客流"}));
  fireEvent.click(screen.getByRole("button",{name:skip?"本次跳过":"提交补充信息"}));
  expect(await screen.findByText("各店记录")).toBeVisible();
  expect(screen.queryByRole("link",{name:"各店记录"})).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({message:prompt,period:"week",asOf:props.asOf,evidenceScope:"store",processorId:processor.id});
  const followUp=JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
  expect(followUp).toEqual({sessionId:"group-7",processorId:processor.id,period:"week",asOf:props.asOf,clarificationId:"question-1",evidenceScope:"store",
    ...(skip?{skip:true,message:"本次跳过，按已有资料继续。"}:{message:"客流",skip:false,responses:[{questionId:"q1",choiceIds:["c1-2"],text:""}]})});
  for(const request of requests){
    const url=new URL(request,location.href);
    expect(url.pathname).toMatch(/^\/api\/merchant\/diagnosis\/chat\/(history|starters|runs(\/run-\d+\/events)?)$/);
    expect(url.searchParams.get("scopeKey")).toBe("owner-set-1");
    if(url.pathname.endsWith("/events"))expect(url.searchParams.get("after")).toBe("0");
  }
  const params=new URL(location.href).searchParams;
  expect(params.get("sessionId")).toBe("group-7");
  expect(params.get("scope")).toBe("all");
  expect(params.has("shop")).toBe(false);
  expect(sessionStorage.getItem("b1:last-session:v2:all:owner-set-1")).toBe("group-7");
});

it("只答第二题并附文件，首题保留空值，选项和自填文字仍属于原题",
  /** 标签为“跳过”的选项只表示该题的选择，不代表主动跳过整个追问。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    const question = clarification("partial", ["在哪一天？", "哪些渠道？"], [[], ["跳过", "线上"]], [false, true]);
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "table" },
      { type: "clarification", text: "请补充预约范围。", ...question }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "table" },
        { type: "done", text: "已核对本次预约范围。" }));
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}><DiagnosisChat {...props}/></SpaceContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "跳过" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "线上" }));
    fireEvent.change(screen.getByRole("textbox", { name: "哪些渠道？" }), { target: { value: "只看午市" } });
    chooseFiles();
    act(
      /** 使用资料面板实际交给输入区的已选文件。 */
      (): void => open.mock.calls[0][0].onChoose?.([{ id: "a", title: "预约.csv" }]),
    );
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("button", { name: "在地图上标注门店入口" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("已核对本次预约范围。");
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
      sessionId: "table", clarificationId: "partial", skip: false,
      evidenceScope: "store", workspaceFileIds: ["a"],
      responses: [
        { questionId: "q1", choiceIds: [], text: "" },
        { questionId: "q2", choiceIds: ["c2-1", "c2-2"], text: "只看午市" },
      ],
    });
  },
);

it("推荐问题默认结合本店资料和所选文件，不要求额外选择资料范围",
  /** 加号选入的资料应随推荐问题一起发送。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "files" }, { type: "done", text: "已回复。" }));
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}><DiagnosisChat {...props}/></SpaceContext.Provider>);
    await screen.findByRole("button", { name: "添加资料" });
    chooseFiles();
    act(
      /** 从资料空间选择一份历史版本。 */
      (): void => open.mock.calls[0][0].onChoose?.([{ id: "a", title: "预约.csv" }]),
    );
    expect(screen.queryByRole("button", { name: "资料使用说明" })).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText("本轮资料范围")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    await screen.findByText("已回复。");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      message: "最近实收有哪些变化？", evidenceScope: "store",
      workspaceFileIds: ["a"], attachmentsOnly: false,
    });
  },
);

it("换设备后仍能查看本轮依据并在仅文件范围内继续作答",
  /** 仅从历史恢复追问和依据，既无本地续读键，也不允许根据位置文案扩大范围。 */
  async (): Promise<void> => {
    const source = { id: "source", name: "预约记录", summary: "本期有 8 条预约，缺少渠道。" };
    const pending = clarification("pending", ["门店位置和渠道？"], [["线上", "线下"]]);
    histories.set("files", {
      id: "files", title: "已授权预约表", period: "week", asOf: props.asOf, updatedAt: props.asOf,
      status: "waiting", kind: "diagnosis", turns: [{
        turnId: "prior", question: "这份预约表里有几笔？", answer: "请核实渠道。", progress: [], sources: [source],
        evidenceScope: "selectedFiles", workspaceFileIds: ["a"], clarification: pending,
      }],
    });
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "files" }, { type: "done", text: "已核对渠道。" }));
    window.history.replaceState({}, "", "?sessionId=files");
    render(<DiagnosisChat {...props}/>);
    await openSources(1);
    expect(screen.getByText(source.summary)).toBeVisible();
    expect(await screen.findByText("沿用原问题范围，仅用选中文件")).toBeVisible();
    expect(screen.queryByRole("button", { name: /补录经营数据|授权自动整理/ })).toBeNull();
    expect(screen.queryByText("同时使用门店资料")).toBeNull();
    expect(screen.queryByText("在地图上标注门店入口")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "线上" }));
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    await screen.findByText("已核对渠道。");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      evidenceScope: "selectedFiles", clarificationId: "pending", workspaceFileIds: ["a"],
      responses: [{ questionId: "q1", choiceIds: ["c1-1"], text: "" }],
    });
  },
);

it("同一文件的使用状态逐步升级，两次独立核算与资料缺口能从历史完整回看",
  /** 先通过流查看来源变化，再清空本机记录，仅依靠服务端保存的结果快照恢复界面。 */
  async (): Promise<void> => {
    const id = crypto.randomUUID();
    const file: ChatSource = {
      id, fileId: id, version: 2, name: "两周预约.xlsx", summary: "商家选入本轮。", stage: "provided",
    };
    const read: ChatSource = { ...file, stage: "read", summary: "已读取 180 条预约。" };
    const cited: ChatSource = { ...read, stage: "cited" };
    const resultId = crypto.randomUUID();
    const rate: ChatSource = {
      ...cited, id: resultId, resultId, fileName: file.name, sheet: "预约明细", name: "取消率",
      metric: "取消数合计 ÷ 预约数合计", summary: "本期上升 2.5 个百分点。",
      details: ["上期 6/80（7.5%）", "本期 10/100（10%）"],
    };
    const otherId = crypto.randomUUID();
    const channel: ChatSource = {
      ...rate, id: otherId, resultId: otherId, name: "渠道变化", stage: "read", metric: "按渠道汇总取消数",
      summary: "线上增加 4 笔。", details: ["线上 4 → 8", "到店 2 → 2"], truncated: true,
    };
    const oldId = crypto.randomUUID();
    const previous: ChatSource = {
      ...file, id: oldId, fileId: oldId, version: 1, stage: "searched",
      summary: "命中同名旧表。", limitations: ["没有可用工作表。"],
    };
    const scanned: ChatSource = {
      id: "scan", name: "说明.pdf", stage: "provided", summary: "已选中扫描件。", limitations: ["未能提取正文。"],
    };
    const stream = liveStream("rates");
    const view = <SpaceContext.Provider value={{ open: vi.fn(), register: vi.fn() }}>
      <DiagnosisChat {...props}/>
    </SpaceContext.Provider>;
    const page = render(view);
    const question = "最近实收有哪些变化？";
    fireEvent.click(await screen.findByRole("button", { name: question }));
    stream.send({ type: "session", sessionId: "rates", workspaceFileIds: [id] });
    stream.send({ type: "source", source: file });
    await openSources(1);
    expect(screen.getByText("仅提供")).toBeVisible();
    stream.send({ type: "source", source: { ...file, stage: "searched" } });
    expect(await screen.findByText("已检索")).toBeVisible();
    stream.send({ type: "source", source: read });
    expect(await screen.findByText("已读取")).toBeVisible();
    const sources = [cited, rate, channel, previous, scanned];
    for (const source of sources) stream.send({ type: "source", source });
    stream.send({ type: "source", source: file });
    const answer = "线上取消增加。";
    stream.send({ type: "done", text: answer, turnId: "calculation" });
    stream.close();
    await screen.findByText(answer);
    /** 核对可见的业务数据，链接只能指向本店本轮的具体文件版本。 */
    function checkSources(): void {
      expect(screen.getByText("资料来源（5）")).toBeVisible();
      expect(screen.getByText("部分资料受限")).toBeVisible();
      expect(screen.getAllByText("已引用")).toHaveLength(2);
      expect(screen.getByText("已读取")).toBeVisible();
      expect(screen.getByText("已检索")).toBeVisible();
      expect(screen.getByText("仅提供")).toBeVisible();
      expect(screen.queryByText(file.summary)).toBeNull();
      expect(screen.getAllByText("两周预约.xlsx · 版本 2 · 工作表「预约明细」")).toHaveLength(2);
      expect(screen.getByText("统计口径 · 取消数合计 ÷ 预约数合计")).toBeVisible();
      for (const item of sources) {
        expect(screen.getByText(item.summary)).toBeVisible();
        for (const line of [...item.details ?? [], ...item.limitations ?? []]) expect(screen.getByText(line)).toBeVisible();
      }
      expect(screen.getByText("内容已截断，仅展示部分数据。")).toBeVisible();
      expect(screen.queryByRole("button", { name: "本次引用资料" })).toBeNull();
      const base = "/api/merchant/shops/test-store/diagnosis/workspace?sessionId=rates&id=";
      for (const [i, link] of screen.getAllByRole("link", { name: "预览原件" }).entries()) {
        expect(link).toHaveAttribute("href", base + sources[i].fileId + "&format=preview");
      }
      const downloads = screen.getAllByRole("link", { name: "下载原件" });
      expect(downloads).toHaveLength(4);
      expect(downloads[1]).toHaveAttribute("href", base + id + "&format=download");
    }
    await openSources(5);
    checkSources();
    page.unmount();
    sessionStorage.clear();
    histories.set("rates", {
      id: "rates", title: question, period: "week", asOf: props.asOf, updatedAt: props.asOf,
      status: "done", kind: "diagnosis", turns: [{ question, answer, sources, progress: [], turnId: "calculation", runId: "run-1",
        workspaceFileIds: [id], evidenceScope: "selectedFiles" }],
    });
    window.history.replaceState({}, "", "?sessionId=rates");
    render(view);
    await openSources(5);
    checkSources();
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);

it("跨店依据按纯文本展示，历史中残留的文件编号不会生成单店入口",
  /** 使用真实历史选择流程验证跨店视图不会拼接预览地址，也不会执行摘要内的标签。 */
  async (): Promise<void> => {
    const id = "group";
    const summary = '<a href="/other">查看附件</a>';
    histories.set(id, {
      id, kind: "diagnosis", title: "门店变化", status: "done", period: "week", asOf: props.asOf, updatedAt: props.asOf,
      turns: [{ question: "各店情况如何？", answer: "部分缺测。", progress: [],
        sources: [{ id: "store", name: "点位访问", summary, fileId: crypto.randomUUID(), stage: "read" }] }],
    });
    window.history.replaceState({}, "", "?scope=all&sessionId=group");
    render(<DiagnosisChat allScopeKey="group-1" shopName="所有门店" enabled period="week" asOf={props.asOf} location={null}/>);
    await openSources(1);
    expect(screen.getByText(summary)).toBeVisible();
    expect(screen.queryByRole("link", { name: /原件|查看附件/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /补录经营数据|授权自动整理/ })).toBeNull();
  },
);

it("回看照片、地图与评价原文无需查询旧报告目录",
  /** 现场事件沿用当前会话的可回看证据，按需打开原图、地图和商家导入的评价。 */
  async (): Promise<void> => {
    const open = vi.fn<(request: SpaceRequest) => void>();
    const endpoint = "/api/merchant/shops/test-store/diagnosis";
    const photo: FieldEvidence = {
      kind: "photo", photoId: "photo", uploadedAt: props.asOf, status: "analyzed",
      url: endpoint + "/chat/photo?sessionId=field&photoId=photo",
      observations: [{ text: "门头可见", box: [0, 0, 200, 200] }], visibleText: [], limitations: [],
    };
    const map: FieldEvidence = {
      kind: "map", status: "ready", label: "入口位置", source: "商家标注", observedAt: props.asOf,
      crs: "gcj02", center: { name: "南门", lng: 120, lat: 30 }, places: [], radiusMeters: 200, keyword: "", notes: [],
    };
    const reviews: FieldEvidence = {
      kind: "reviews", label: "评价样本", datasetId: "reviews", observedAt: props.asOf,
      fileName: "评价.csv", shopName: props.shopName, url: endpoint + "/chat/reviews?sessionId=field&datasetId=reviews",
      total: 1, written: 1, dated: 0, start: null, end: null, duplicates: 0, otherStore: 0, omitted: 0,
      draft: 0, anonymousRows: 0, sources: [{ name: "线上", count: 1 }], additionalSources: 0, namedStore: true,
    };
    fetchMock.mockResolvedValueOnce(response(
      { type: "session", sessionId: "field" },
      { type: "evidence", text: "照片", evidence: photo }, { type: "evidence", text: "地图", evidence: map },
      { type: "evidence", text: "评价", evidence: reviews }, { type: "done", text: "已核对。", turnId: "observed" },
    ));
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}><DiagnosisChat {...props}/></SpaceContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    fireEvent.click(await screen.findByText("分析过程"));
    fireEvent.click(await screen.findByRole("button", { name: "查看现场依据" }));
    expect(screen.queryByRole("group", { name: "本条消息的附件" })).toBeNull();
    const request = open.mock.calls[0][0];
    expect(request.turnId).toBeUndefined();
    render(<FileSpace endpoint={endpoint} request={request} onClose={vi.fn()}/>);
    const panel = within(screen.getByRole("region", { name: "本次会话现场依据" }));
    fireEvent.click(panel.getByText("门店现场照片"));
    expect(panel.getByRole("link", { name: "打开门店现场原图" })).toHaveAttribute("href", photo.url);
    const observation = panel.getByRole("button", { name: "门头可见" });
    fireEvent.click(observation);
    expect(observation).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(panel.getByText("入口位置", { selector: "span" }));
    expect(panel.getByRole("img", { name: /点位与已取得的步行路线/ })).toBeVisible();
    fireEvent.click(panel.getByText("评价样本"));
    fetchMock.mockResolvedValueOnce(Response.json({ total: 1, page: 1, pageSize: 10,
      rows: [{ ref: "review-1", source: "线上", channel: "外卖", date: null, stars: 4, text: "门头很醒目。" }] }));
    fireEvent.click(panel.getByRole("button", { name: "查看或检索原文" }));
    expect(await panel.findByText("门头很醒目。")).toBeVisible();
    expect(String(fetchMock.mock.calls[1][0])).toContain(reviews.url + "&page=1");
  },
);

it("坏帧暂停订阅，手动恢复只重读原运行，正文和依据不会重复",
  /** 手动重连前保留部分回答，重放后仅渲染一次。 */
  async (): Promise<void> => {
    fetchMock.mockResolvedValueOnce(new Response('id: 1\ndata: {"type":"delta","text":"已看到部分结果"}\n\nid: 2\ndata: {\n\n',
      { headers: { "Content-Type": "text/event-stream" } }));
    continuation.mockReturnValueOnce(response(
      { sequence: 2, type: "source", source: { id: "1", name: "点位访问", summary: "本期有记录" } },
      { sequence: 3, type: "done", text: "" },
    ));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("重新连接");
    expect(screen.getByText("已看到部分结果")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    await openSources(1);
    expect(screen.getAllByText("已看到部分结果")).toHaveLength(1);
    expect(screen.getAllByLabelText("店主消息")).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(continuation).toHaveBeenCalledWith(1);
  },
);

it("已受理的诊断断流后仍能停止，停止失败可重试并按原游标核对终态",
  /** 只对原运行发出停止请求，断流与请求失败都不代表分析已结束。 */
  async (): Promise<void> => {
    fetchMock.mockResolvedValueOnce(new Response('id: 1\ndata: {"type":"delta","text":"已核对订单"}\n\nid: 2\ndata: {\n\n',
      { headers: { "Content-Type": "text/event-stream" } }))
      .mockResolvedValueOnce(Response.json({ error: "暂停服务，请重试。" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    continuation.mockReturnValueOnce(response(
      { sequence: 2, type: "error", code: "user_stopped", text: "本轮已停止。" },
    ));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    expect(await screen.findByText("连接中断")).toBeVisible();
    expect(screen.queryByText("分析已中断")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "停止诊断" }));
    expect(await screen.findByText("暂停服务，请重试。")).toBeVisible();
    expect(continuation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "停止诊断" }));
    expect(await screen.findByText("已手动停止")).toBeVisible();
    expect(screen.getAllByText("已核对订单")).toHaveLength(1);
    expect(continuation).toHaveBeenCalledWith(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetchMock.mock.calls.slice(1)) {
      expect(url).toMatch(/\/chat\/runs\/run-1$/);
      expect(options?.method).toBe("DELETE");
    }
  },
);

it("只有确认的用户停止才显示手动停止，停止请求本身不代表终态",
  /** 先收到 DELETE 回执，再通过订阅收到带有其它文案的停止事件。 */
  async (): Promise<void> => {
    const stream = liveStream("stopping");
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    const fileId = crypto.randomUUID();
    stream.send({ type: "source", source: { id: fileId, fileId, name: "分析成果", summary: "已登记",
      fileName: "实收清单.txt", version: 1, generated: true } });
    await act(
      /** 发布可见的部分回答。 */
      async (): Promise<void> => stream.send({ type: "delta", text: "当前已有三条记录。" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "停止诊断" }));
    expect(await screen.findByRole("button", { name: "正在停止诊断…" })).toBeDisabled();
    expect(screen.queryByText("已手动停止")).toBeNull();
    expect(screen.queryByText("实收清单.txt")).toBeNull();
    expect(fetchMock.mock.calls[1][1]?.method).toBe("DELETE");
    await act(
      /** 服务端独立确认停止并保留部分结果。 */
      async (): Promise<void> => {
        stream.send({ type: "error", text: "按你的要求结束本轮。", code: "user_stopped" });
        stream.close();
      },
    );
    expect(await screen.findByText("已手动停止")).toBeVisible();
    expect(screen.queryByText("实收清单.txt")).toBeNull();
    expect(screen.queryByLabelText("下载实收清单.txt")).toBeNull();
    expect(screen.getByText("当前已有三条记录。")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "想分析的经营问题" })).toBeEnabled();
  },
);

it("跨设备恢复进行中的跨店诊断，停止中不重复提交也不重复取消",
  /** 清空本地状态后以当前会话查找运行，按业务编号重放已停止结果。 */
  async (): Promise<void> => {
    const run: ClientRun = {
      requestId: "request", sessionId: "restored", runId: "original", question: "各店客流情况？",
      evidenceScope: "store", status: "stopping",
    };
    runs.set(run.requestId, run);
    histories.set(run.sessionId, {
      id: run.sessionId, title: run.question, period: "week", asOf: props.asOf, updatedAt: props.asOf,
      kind: "diagnosis", status: "running", turns: [{ ...run, answer: "部分内容", progress: [] }],
    });
    continuation.mockReturnValueOnce(response({ type: "session", sessionId: run.sessionId },
      { type: "error", text: "这轮已经结束。", code: "user_stopped", partialText: "部分内容" }));
    render(<DiagnosisChat allScopeKey="stores" shopName="所有门店" enabled period="week" asOf={props.asOf} location={null}/>);
    expect(await screen.findByText("已手动停止")).toBeVisible();
    expect(screen.getAllByLabelText("店主消息")).toHaveLength(1);
    expect(screen.getByText("部分内容")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "想分析的经营问题" })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("已过期追问不会继续接受提交",
  /** 服务端事件到达时已超过有效期，页面给出重新提问入口。 */
  async (): Promise<void> => {
    const question = clarification("old", ["哪个渠道？"]);
    question.expiresAt = new Date(Date.now() - 1).toISOString();
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "expired" },
      { type: "clarification", text: "补充渠道", ...question }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    expect(await screen.findByText("上次补数已超时，可重新发送经营问题。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "本次跳过" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "想分析的经营问题" })).toBeEnabled();
  },
);

it("换页后服务端已继续对话，旧轮次续读键不会覆盖最新追问",
  /** 以远端业务历史为准，避免另一设备的后续轮次被旧订阅移位。 */
  async (): Promise<void> => {
    const id = "later";
    histories.set(id, {
      id, kind: "diagnosis", title: "查预约", status: "waiting", period: "week", asOf: props.asOf, updatedAt: props.asOf,
      turns: [
        { runId: "first", requestId: "request", question: "先查客流", answer: "有部分记录。", progress: [] },
        { runId: "second", requestId: "next", question: "再看预约", answer: "请确认时段。", progress: [],
          clarification: clarification("new", ["哪天？"]), evidenceScope: "store" },
      ],
    });
    sessionStorage.setItem("b1:run:v2:" + props.shopId + ":" + id, JSON.stringify({
      sessionId: id, requestId: "request", runId: "first",
    }));
    render(<DiagnosisChat {...props}/>);
    expect(await screen.findByRole("textbox", { name: "哪天？" })).toBeVisible();
    expect(screen.getAllByLabelText("店主消息").at(-1)).toHaveTextContent("再看预约");
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("仅允许将单店授权下已完成、非跳过且有正文的本轮消息保存为笔记",
  /** 含展示占位、跳过、只读附件和未结束追问的历史均不产生保存入口。 */
  async (): Promise<void> => {
    const id = "notes";
    const turn: HistoryExchange = {
      turnId: "done", question: "午市临时加了两名员工", answer: "本期人手有变化。", progress: [], evidenceScope: "store",
    };
    histories.set(id, {
      id, kind: "diagnosis", title: "本周人效", status: "waiting", period: "week", asOf: props.asOf, updatedAt: props.asOf,
      turns: [
        turn, { ...turn, turnId: "skipped", skipped: true },
        { ...turn, turnId: "files", evidenceScope: "selectedFiles" },
        { ...turn, turnId: "placeholder", attachmentsOnly: true },
        { ...turn, turnId: "empty", answer: "" },
        { ...turn, turnId: "pending", clarification: clarification("waiting", ["当日工时？"]) },
      ],
    });
    const open = vi.fn<(request: SpaceRequest) => void>();
    render(<SpaceContext.Provider value={{ open, register: vi.fn() }}><DiagnosisChat {...props}/></SpaceContext.Provider>);
    const menus = await screen.findAllByRole("button", { name: "更多操作" });
    expect(screen.getAllByText("将店主消息存为笔记")).toHaveLength(1);
    fireEvent.click(menus[0]);
    fireEvent.click(await screen.findByRole("button", { name: "将店主消息存为笔记" }));
    expect(open).toHaveBeenCalledWith({ mode: "note", sessionId: id, turnId: "done", question: turn.question });
  },
);

it("多题答复合计超过上限时保留原文，提示精简后再提交",
  /** 每题各自符合限制，但合并选项和文字后超出统一消息长度。 */
  async (): Promise<void> => {
    const pending = clarification("combined", ["周一", "周二", "周三", "周四"]);
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "long" },
      { type: "clarification", text: "请补充四天的记录。", ...pending }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "long" }, { type: "done", text: "已核对记录。" }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    const text = "甲".repeat(1000);
    for (const name of pending.questions) {
      fireEvent.change(await screen.findByRole("textbox", { name }), { target: { value: text } });
    }
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    expect(screen.getByRole("alert")).toHaveTextContent("4000");
    expect(screen.getByRole("textbox", { name: "周四" })).toHaveValue(text);
    expect(fetchMock).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("textbox", { name: "周四" }), { target: { value: "上午" } });
    fireEvent.click(screen.getByRole("button", { name: "提交补充信息" }));
    expect(await screen.findByText("已核对记录。")).toBeVisible();
  },
);

it("分析中断时仍能确认原笔记草案，重试不重发问题，换设备按最新回执显示",
  /** 混合任务的正文、提案与报告分别回放，确认失败时不据模型文案断言已保存。 */
  async (): Promise<void> => {
    const id = crypto.randomUUID(), turnId = crypto.randomUUID();
    const target = { id: crypto.randomUUID(), revision: 2, title: "东门", body: "东门正常通行" };
    const proposal: NoteProposal = {
      id: crypto.randomUUID(), source: "东门临时施工", title: "东门施工", body: "东门施工期间改由西门通行。",
      digest: "e".repeat(64), status: "pending", expiresAt: new Date(Date.now() + 3600000).toISOString(), target,
    };
    const report: ChatReport = { title: "客流周报", summary: "其他指标已核对。", html: false, excel: false, missing: ["html"] };
    const confirmed: NoteProposal = { ...proposal, status: "confirmed", saved: { id: target.id, revision: 3 } };
    fetchMock.mockResolvedValueOnce(response(
      { type: "session", sessionId: id }, { type: "noteProposal", proposal }, { type: "noteProposal", proposal },
      { type: "error", text: "客流查询中断。", partialText: "其他指标已核对。", report, turnId },
    )).mockResolvedValueOnce(Response.json({ error: "正在更新，请重试。" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ proposal: confirmed }));
    const page = render(<DiagnosisChat {...props}/>);
    fireEvent.change(await screen.findByRole("textbox", { name: "想分析的经营问题" }),
      { target: { value: "记住东门临时施工，再算本周客流" } });
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    const card = within(await screen.findByRole("region", { name: "经营笔记草案" }));
    expect(screen.getByRole("button", { name: "补齐缺失文件" })).toBeVisible();
    expect(card.getByText("东门临时施工")).toBeVisible();
    expect(card.getByText("原笔记 · 版本 2")).toBeVisible();
    expect(card.getByText(target.body)).toBeVisible();
    expect(card.getByText(proposal.body)).toBeVisible();
    const confirm = card.getByRole("button", { name: "确认保存" });
    fireEvent.click(confirm);
    expect(await card.findByRole("alert")).toHaveTextContent("正在更新，请重试。");
    fireEvent.click(confirm);
    expect(await card.findByRole("status")).toHaveTextContent("已保存到本店笔记 · 版本 3");
    expect(screen.getByText("其他指标已核对。")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetchMock.mock.calls.slice(1)) {
      expect(url).toBe("/api/merchant/shops/test-store/diagnosis/notes");
      expect(JSON.parse(String(options?.body))).toEqual({ sessionId: id, proposalId: proposal.id, digest: proposal.digest, decision: "confirm" });
    }
    page.unmount();
    sessionStorage.clear();
    histories.set(id, { id, kind: "diagnosis", title: "查客流", period: "week", asOf: props.asOf,
      status: "interrupted", updatedAt: props.asOf, turns: [{ turnId, progress: [], question: "记住东门临时施工，再算本周客流",
        answer: "其他指标已核对。", error: "客流查询中断。", evidenceScope: "store", noteProposals: [confirmed], report }] });
    window.history.replaceState({}, "", "?sessionId=" + id);
    render(<DiagnosisChat {...props}/>);
    expect(await screen.findByText("已保存到本店笔记 · 版本 3")).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认保存" })).toBeNull();
    expect(screen.getByRole("button", { name: "补齐缺失文件" })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  },
);

it("追问与报告互不阻塞，拒绝草案不改变补录回执和待答问题",
  /** 用追问终态验证各类独立操作不会互相覆盖。 */
  async (): Promise<void> => {
    const sessionId = crypto.randomUUID(), turnId = crypto.randomUUID();
    const proposal: NoteProposal = { id: crypto.randomUUID(), digest: "a".repeat(64), source: "本周延时营业",
      title: "营业时间", body: "本周延时营业", status: "pending", expiresAt: new Date(Date.now() + 3600000).toISOString() };
    fetchMock.mockResolvedValueOnce(response(
      { type: "session", sessionId, supplement: { scope: "晚市", estimated: true, saveToShop: true,
        metrics: [{ metric: "orders", current: 0 }, { label: "预订", unit: "桌", previous: 2 }] } },
      { type: "noteProposal", proposal },
      { type: "clarification", ...clarification("period", ["几点打烊？"]), text: "请核对时间。", turnId,
        report: { title: "营业概况", html: true, excel: false } },
    )).mockResolvedValueOnce(Response.json({ proposal: { ...proposal, status: "cancelled" } }));
    render(<DiagnosisChat {...props}/>);
    fireEvent.click(await screen.findByRole("button", { name: "最近实收有哪些变化？" }));
    fireEvent.click(await screen.findByRole("button", { name: "拒绝保存" }));
    expect(await screen.findByText("草案已取消，未保存")).toBeVisible();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ decision: "reject" });
    expect(screen.getByRole("textbox", { name: "几点打烊？" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "查看图文报告：营业概况" })).toBeVisible();
    const supplemental = within(screen.getByRole("region", { name: "本轮补录" }));
    expect(supplemental.getByText("商家估算 · 已保存到本店")).toBeVisible();
    expect(supplemental.getAllByText("未填")).toHaveLength(2);
    expect(supplemental.getByText("0")).toBeVisible();
  },
);

it("旧文件范围的续问在刷新后仍受限，移除文件不能查店，新建诊断恢复默认",
  /** 通过真实会话恢复与连续两次提交检查范围，旧草稿的门店选项不得扩大本轮范围。 */
  async (): Promise<void> => {
    const sessionId = "restricted";
    const question = "请核对预约数";
    const processor = { id: "c".repeat(64) };
    photos.set("photo", "入口.jpg");
    histories.set(sessionId, {
      id: sessionId, title: question, period: "week", status: "done", kind: "diagnosis", asOf: props.asOf,
      updatedAt: props.asOf, turns: [{
        question, answer: "已核对预约表。", progress: [], turnId: "prior", evidenceScope: "selectedFiles",
        workspaceFileIds: ["a", "photo"],
      }],
    });
    window.history.replaceState({}, "", "?sessionId=" + sessionId);
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId },
      { type: "done", text: "周二多了两笔。", turnId: "more" }))
      .mockResolvedValueOnce(response({ type: "session", sessionId: "new-store" },
        { type: "done", text: "已结合门店核对。", turnId: "store" }));
    const view = render(<DiagnosisChat {...props} processor={processor}/>);
    const tray = await screen.findByRole("group", { name: "本轮所选资料" });
    expect(within(tray).getByText("预约.csv")).toBeVisible();
    expect(within(tray).queryByLabelText("预览 入口.jpg")).toBeNull();
    expect(screen.getByText("沿用原问题范围，仅用选中文件")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
    expect(screen.queryByRole("button", { name: /补录经营数据|授权自动整理/ })).toBeNull();
    expect(screen.getByRole("button", { name: "从相册选择" })).toBeVisible();
    view.unmount();
    sessionStorage.clear();
    sessionStorage.setItem("b1:composer:v2:" + props.shopId + ":" + sessionId + ":message", JSON.stringify({
      text: "周二呢？", includeStore: true, references: [{ id: "a", title: "预约.csv", mime: "text/csv" }],
    }));
    render(<DiagnosisChat {...props} processor={processor}/>);
    expect(await screen.findByRole("textbox", { name: "想分析的经营问题" })).toHaveValue("周二呢？");
    expect(screen.getByText("沿用原问题范围，仅用选中文件")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await screen.findByText("周二多了两笔。");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent).toMatchObject({ sessionId, message: "周二呢？", evidenceScope: "selectedFiles", workspaceFileIds: ["a"] });
    expect(sent).not.toHaveProperty("imageFileIds");
    fireEvent.click(await screen.findByRole("button", { name: "移除 预约.csv" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "结合门店资料再看" } });
    expect(screen.getByRole("button", { name: "发送经营问题" })).toBeDisabled();
    expect(screen.getByText("请重新选择文件，或新建诊断。")).toBeVisible();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(fetchMock).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "新建诊断" }));
    const input = await screen.findByRole("textbox", { name: "想分析的经营问题" });
    expect(input).toHaveValue("");
    fireEvent.change(input, { target: { value: "本店今天多少预约？" } });
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    await screen.findByText("已结合门店核对。");
    const next = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(next).toMatchObject({ message: "本店今天多少预约？", evidenceScope: "store" });
    expect(next).not.toHaveProperty("sessionId");
    expect(next).not.toHaveProperty("workspaceFileIds");
  },
);

it("历史附件读取失败时仅文件边界不变，可移除后重新选择",
  /** 拒绝读取旧版本，防止续问卡死或退回全店。 */
  async (): Promise<void> => {
    const sessionId = "missing";
    histories.set(sessionId, {
      id: sessionId, title: "本周预约", period: "week", status: "done", kind: "diagnosis", asOf: props.asOf,
      updatedAt: props.asOf, turns: [{
        question: "看下预约", answer: "已核对。", progress: [], turnId: "only", evidenceScope: "selectedFiles",
        workspaceFileIds: ["missing"],
      }],
    });
    const server = globalThis.fetch;
    vi.stubGlobal("fetch",
      /** 仅让输入文件复核失败，会话本身仍可读。 */
      (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => String(input).includes("view=input-files") ?
        Promise.resolve(Response.json({}, { status: 403 })) : server(input, init),
    );
    window.history.replaceState({}, "", "?sessionId=" + sessionId);
    render(<DiagnosisChat {...props}/>);
    expect(await screen.findByText("原文件不可用，请重新读取或移除后再继续。")).toBeVisible();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "月度呢？" } });
    expect(screen.getByRole("button", { name: "发送经营问题" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /移除 原文件/ }));
    expect(screen.getByText("请重新选择文件，或新建诊断。")).toBeVisible();
    expect(screen.getByRole("button", { name: "发送经营问题" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("桌面中文输入与换行不误发，回车只发送一次，复制不包含工具进度",
  /** 公开回执可展开核对，复制动作不写入门店，也不重新执行。 */
  async (): Promise<void> => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "keys" },
        { type: "progress", kind: "stage", text: "核对本店经营数据" },
        { type: "source", source: { id: "record", name: "收款", summary: "本期收款 10 笔", stage: "read" } },
        { type: "done", text: "合计 10 笔。", turnId: "receipt" }));
      render(<DiagnosisChat {...props}/>);
      const input = await screen.findByRole("textbox", { name: "想分析的经营问题" });
      fireEvent.change(input, { target: { value: "收款多少笔？" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      expect(fetchMock).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      const receipt = await screen.findByText("已查看经营数据");
      expect(receipt.closest("details")).not.toHaveAttribute("open");
      expect(screen.getByText("资料来源（1）")).not.toBeVisible();
      fireEvent.click(receipt);
      expect(screen.getByText("本期收款 10 笔")).toBeVisible();
      expect(screen.getByText(/默认统计区间.*截止.*默认按北京时间/)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "复制回答" }));
      expect(await screen.findByText("已复制")).toBeVisible();
      expect(writeText).toHaveBeenCalledWith("合计 10 笔。");
      fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
      fireEvent.click(screen.getByRole("button", { name: "复制本轮问答" }));
      expect(writeText).toHaveBeenLastCalledWith("收款多少笔？\n\n合计 10 笔。");
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  },
);

it("触屏回车保留编辑状态，点击发送才提交",
  /** 在手机输入时保留同一节点，支持光标和输入法。 */
  async (): Promise<void> => {
    vi.stubGlobal("matchMedia",
      /** 模拟只有触控输入的主指针。 */
      (): Pick<MediaQueryList, "matches"> => ({ matches: true }),
    );
    fetchMock.mockResolvedValueOnce(response({ type: "session", sessionId: "touch" },
      { type: "done", text: "门口客流持平。" }));
    render(<DiagnosisChat {...props}/>);
    const input = await screen.findByRole("textbox", { name: "想分析的经营问题" });
    input.focus();
    fireEvent.change(input, { target: { value: "门口客流怎么样？" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送经营问题" }));
    expect(await screen.findByText("门口客流持平。")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);
