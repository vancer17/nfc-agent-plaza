// @vitest-environment node
/** B1 真实路由与临时门店库联测。仅替换登录上下文，验证授权、受理、追问、失租及断线恢复。 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as execute } from "@/app/api/internal/b1/execution/route";
import { POST as submitGroup } from "@/app/api/merchant/diagnosis/chat/runs/route";
import { GET as groupEvents } from "@/app/api/merchant/diagnosis/chat/runs/[runId]/events/route";
import { POST as storePost } from "@/app/api/b1/store-tools/route";
import { POST, GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/route";
import { DELETE } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/route";
import { GET as eventsGET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/events/route";
import { clientRunSchema, clarificationSchema, type Clarification, type ClientRun } from "@/domain/b1/chat";
import { clarificationTool, jobSchema, storeToolHeader, type Job, type RunReport } from "@/domain/b1/execution";
import { createShop, withShopDb } from "@/server/shops/store";
import * as shopHttp from "@/server/shops/http";
import { getWorkspaceItem, saveWorkspaceUpload } from "./workspace-store";
import { historyDetail } from "./history";
import { findRun } from "./chat-runs";
import { claimJob } from "./chat-execution";
import { merchantSupplement } from "./chat-supplement";
import { cleanupSnapshots } from "./run-snapshot";
import { guardChatEvents } from "./chat-events-http";
import { groupPageScope } from "./group-scope";

vi.mock("@/server/merchant-context",
  /** 测试使用固定的经营者，授权仍由真实门店库核对。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

const owner = "runs-owner", base = "https://example.test", token = randomBytes(32).toString("hex");
let dir: string, shop: string;
beforeEach(
  /** 每例独立初始化业务库，不加载本机模型或经营数据。 */
  (): void => {
    dir = mkdtempSync(join(tmpdir(), "b1-runs-"));
    vi.stubEnv("SHOP_DATA_DIR", dir);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    vi.stubEnv("B1_WORKER_TOKEN", token);
    shop = createShop(owner, { name: "一店样本", category: "hotel" }).merchant.id;
  },
);
afterEach(
  /** 释放模拟身份、测试快照和门店业务库。 */
  (): void => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  },
);

/** 组装来自工作台页面的请求，默认按一次独立提交分配业务编号。 */
function req(path: string, method = "GET", data?: object, requestId: string = randomUUID()): Request {
  return new Request(base + path, { method, headers: { Origin: base, "X-B1-Request-Id": requestId },
    body: data && JSON.stringify(data) });
}

/** 在指定门店下提交问题，使用真实路由校验受理格式。 */
async function accept(data: object, requestId?: string): Promise<ClientRun> {
  const response = await POST(req("/runs", "POST", data, requestId), { params: Promise.resolve({ id: shop }) });
  expect(response.status).toBe(202);
  return clientRunSchema.parse(await response.json());
}

/** 构造单店订阅和停止所使用的路由参数。 */
function params(runId: string, id = shop): { params: Promise<{ runId: string; id: string }> } {
  return { params: Promise.resolve({ runId, id }) };
}

/** 工作进程使用独立 Bearer 凭据，浏览器头只能用于拒绝测试。 */
function internal(body: object, key = token, headers: Record<string, string> = {}): Promise<Response> {
  return execute(new Request(base + "/api/internal/b1/execution", {
    method: "POST", headers: { Authorization: "Bearer " + key, ...headers }, body: JSON.stringify(body),
  }));
}

/** 从内部路由获取执行票据，不允许商户请求直接指定要领取的轮次。 */
async function claim(): Promise<Job> {
  const response = await internal({ op: "claim" });
  expect(response.status).toBe(200);
  return z.object({ job: jobSchema }).parse(await response.json()).job;
}

/** 用领取时的代次和票据回报执行检查点。 */
async function report(job: Job, eventKey: number, event: RunReport, status = 200): Promise<void> {
  const { attempt, ticket, runId } = job;
  expect((await internal({ op: "report", runId, attempt, ticket, eventKey, event })).status).toBe(status);
}

const started = { kind: "started", thread: "private-thread", turn: "private-turn" } as const;
const done = { kind: "done", text: "已核对业务证据。" } as const;

/** 通过无状态 MCP 协议实际查询目录或调用工具，参数与调用编号分离。 */
async function tool(access: string, name?: string, args: object = {}, callId: string = randomUUID()): Promise<string> {
  const response = await storePost(new Request(base + "/api/b1/store-tools", {
    method: "POST", headers: { [storeToolHeader]: access, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list",
      params: name ? { name, arguments: args, _meta: { callId } } : {} }),
  }));
  if (response.status === 403) return "已撤权";
  expect(response.status).toBe(200);
  const body = z.object({ result: z.unknown().optional(), error: z.unknown().optional() }).parse(await response.json());
  if (!name || body.error) return JSON.stringify(body);
  return z.object({ content: z.array(z.object({ text: z.string() })) }).parse(body.result).content[0].text;
}

/** 确定性模拟工作进程在派发前后停止续租，无需真实等待过期。 */
function lose(job: Job): void {
  withShopDb(
    /** 只推进过期条件，真实回收逻辑由调度器执行。 */
    (db: DatabaseSync): void => { db.prepare("UPDATE b1_runs SET until_ms=1 WHERE id=?").run(job.runId); },
  );
}

it("重复受理、断开恢复及重送回执只生成一次，终态提交立刻撤权",
  /** 使用有序回执重放、同键冲突和 SSE 恢复校验公开事件及历史的一致性。 */
  async (): Promise<void> => {
    const question = { message: "本周经营如何？" }, run = await accept(question);
    expect(await accept(question, run.requestId)).toEqual(run);
    const ctx = { params: Promise.resolve({ id: shop }) };
    expect((await POST(req("/", "POST", { message: "不同" }, run.requestId), ctx)).status).toBe(409);
    expect((await POST(req("/", "POST", { ...question, sessionId: run.sessionId }), ctx)).status).toBe(409);
    const lookup = await GET(req("/?requestId=" + run.requestId), ctx);
    expect(await lookup.json()).toEqual({ run });
    const first = await eventsGET(req("/"), params(run.runId)), reader = first.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("id: 2\n");
    await reader.cancel();
    const job = await claim();
    expect(job.runId).toBe(run.runId);
    expect(await tool(job.access)).toContain("get_business_records");
    expect(await tool(job.access, "get_store_overview")).toContain("授权无效");
    await report(job, 2, done, 409);
    await report(job, 1, started);
    await report(job, 1, started);
    await report(job, 1, done, 409);
    const overview = await tool(job.access, "get_store_overview", {}, "first-call");
    expect(overview).toContain("一店样本");
    expect(await tool(job.access, "get_store_overview", {}, "first-call")).toBe(overview);
    expect(await tool(job.access, "get_business_records", {}, "first-call")).toContain("已使用");
    await report(job, 2, { kind: "delta", text: "已核对" });
    await report(job, 3, { kind: "usage", input: 800, output: 16 });
    await report(job, 4, done);
    await report(job, 4, done);
    await report(job, 5, done, 403);
    expect(await tool(job.access)).toBe("已撤权");
    const resume = req("/events");
    resume.headers.set("Last-Event-ID", "2");
    const stream = await (await eventsGET(resume, params(run.runId))).text();
    expect(stream.startsWith("id: 3\n")).toBe(true);
    expect(stream.match(/"type":"source"/g)).toHaveLength(1);
    expect(stream.match(/"type":"done"/g)).toHaveLength(1);
    for (const secret of [job.ticket, job.access, "private-thread", "private-turn", "快照生成时间"]) {
      expect(stream).not.toContain(secret);
    }
    const history = historyDetail(owner, shop, run.sessionId);
    expect(history.turns[0]).toMatchObject({ answer: done.text, sources: [{ name: "门店概况" }] });
    expect((await accept(question, run.requestId)).turnId).toBe(history.turns[0].turnId);
    expect((await DELETE(req("/", "DELETE"), params(run.runId))).status).toBe(200);
    expect(findRun(owner, shop, "session", run.sessionId)?.status).toBe("done");
    await cleanupSnapshots();
    expect(readdirSync(join(dir, "b1-runs"))).toEqual([]);
    const next = await accept({ ...question, sessionId: run.sessionId });
    expect(next.runId).not.toBe(run.runId);
    expect(JSON.parse((await claim()).prompt).上次提问).toBe(question.message);
  },
);

it("执行入口拒绝混用身份和过期票据，派发前失租可重领，派发后保留正文且不重发",
  /** 检验同一经营者的并发限制和每次尝试的权限撤销。 */
  async (): Promise<void> => {
    for (const header of ["Origin", "Cookie"]) {
      expect((await internal({ op: "claim" }, token, { [header]: base })).status).toBe(403);
    }
    expect((await internal({ op: "claim" }, "wrong")).status).toBe(403);
    expect((await internal({ op: "claim", owner })).status).toBe(422);
    const first = await accept({ message: "查询第一轮" });
    const second = await accept({ message: "独立会话" });
    const job = await claim();
    expect(claimJob()).toBeNull();
    lose(job);
    const retry = await claim();
    expect(retry).toMatchObject({ attempt: 2, runId: first.runId });
    expect(retry.ticket).not.toBe(job.ticket);
    expect(await tool(job.access)).toBe("已撤权");
    await report(job, 1, started, 403);
    await report({ ...retry, ticket: retry.access.slice(4) }, 1, started, 403);
    await report(retry, 1, started);
    await report(retry, 2, { kind: "delta", text: "已显示部分" });
    lose(retry);
    expect((await claim()).runId).toBe(second.runId);
    await report(retry, 3, done, 403);
    expect(historyDetail(owner, shop, first.sessionId).turns[0]).toMatchObject({ errorCode: "lease_lost", answer: "已显示部分" });
    expect(await tool(retry.access)).toBe("已撤权");
  },
);

it("先停止立即撤权并拒绝迟到答案，跨源、跨门店和越界事件序号被拒绝",
  /** 已领取任务等待停止确认，未领取的任务直接终结。 */
  async (): Promise<void> => {
    const queued = await accept({ message: "排队任务" });
    await DELETE(req("/", "DELETE"), params(queued.runId));
    expect(claimJob()).toBeNull();
    const run = await accept({ message: "正在执行" });
    const job = await claim();
    await report(job, 1, started);
    const other = createShop(owner, { name: "二店", category: "hotel" }).merchant.id;
    const cross = req("/", "DELETE");
    cross.headers.set("Origin", "https://another.test");
    expect((await DELETE(cross, params(run.runId))).status).toBe(403);
    expect((await DELETE(req("/", "DELETE"), params(run.runId, other))).status).toBe(404);
    for (const cursor of ["-1", "1.2", "999"]) {
      expect((await eventsGET(req("/?after=" + cursor), params(run.runId))).status).toBe(400);
    }
    expect((await DELETE(req("/", "DELETE"), params(run.runId))).status).toBe(200);
    expect(await tool(job.access)).toBe("已撤权");
    const { runId, attempt, ticket } = job;
    expect(await (await internal({ op: "renew", runId, attempt, ticket })).json()).toEqual({ state: "stopping" });
    await report(job, 2, done);
    expect(findRun(owner, shop, "session", run.sessionId)?.status).toBe("stopped");
    expect((await (await eventsGET(req("/"), params(runId))).text())).not.toContain(done.text);
  },
);

it("跨店只读经营查询固定本轮快照，门店增减后目录、调用、订阅和提交全部失效",
  /** 两店同一指标不同值，另一个经营者的同名指标不能混入。 */
  async (): Promise<void> => {
    const other = createShop(owner, { name: "二店样本", category: "hotel" }).merchant.id;
    const outside = createShop("another", { name: "外部店铺", category: "hotel" }).merchant.id;
    const asOf = "2026-05-20T04:00:00.000Z";
    /** 指定固定统计时段写入真实门店经营者填报。 */
    function save(id: string, current: number): void {
      merchantSupplement(id, "week", asOf, {
        scope: "全店", estimated: false, saveToShop: true, metrics: [{ metric: "orders", current }],
      });
    }
    save(shop, 321);
    save(other, 234);
    save(outside, 912345);
    const key = groupPageScope(owner, [{ id: shop }, { id: other }]).clientKey;
    const path = "/?scopeKey=" + key, question = { message: "比较各店订单", asOf };
    for (const bad of ["/", "/?scopeKey=missing", path + "&shop=" + shop, path + "&scopeKey=" + key]) {
      expect((await submitGroup(req(bad, "POST", question))).status).toBeGreaterThanOrEqual(400);
    }
    for (const extra of [{ draftId: randomUUID() }, { shop }, { supplement: {} }, { workspaceFileIds: [randomUUID()] }]) {
      expect((await submitGroup(req(path, "POST", { ...question, ...extra }))).status).toBe(422);
    }
    const run = clientRunSchema.parse(await (await submitGroup(req(path, "POST", question))).json());
    const job = await claim();
    await report(job, 1, started);
    const records = await tool(job.access, "get_business_records");
    for (const value of ["一店样本", "二店样本", "321", "234"]) expect(records).toContain(value);
    expect(records).not.toMatch(/外部店铺|912345/);
    save(shop, 654);
    expect(await tool(job.access, "get_business_records")).toBe(records);
    expect(await tool(job.access)).not.toContain("open_workspace_file");
    expect((await eventsGET(req("/"), params(run.runId))).status).toBe(404);
    const before = await groupEvents(req(path), params(run.runId));
    const reader = before.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(run.sessionId);
    createShop(owner, { name: "三店样本", category: "hotel" });
    expect((await reader.read()).done).toBe(true);
    expect((await groupEvents(req(path), params(run.runId))).status).toBe(409);
    expect((await submitGroup(req(path, "POST", question))).status).toBe(409);
    expect(await tool(job.access, "get_business_records")).toBe("已撤权");
    await report(job, 2, done);
    expect(await tool(job.access)).toBe("已撤权");
  },
);

const ask = {
  title: "请补充预约范围。",
  questions: [
    { question: "门店记录包含 54321 次，比较哪些时段？", choices: ["午市", "晚市"], multiSelect: false },
    { question: "包括哪些渠道？", choices: ["线上", "到店"], multiSelect: true },
  ],
};

/** 从当前历史恢复一项已持久化的多题追问。 */
async function waiting(input: object): Promise<{ run: ClientRun; pending: Clarification }> {
  const run = await accept(input), job = await claim();
  await report(job, 1, started);
  expect(await tool(job.access, clarificationTool, ask)).toContain("等待经营者");
  expect(await tool(job.access)).toBe("已撤权");
  await report(job, 2, done, 403);
  const detail = historyDetail(owner, shop, run.sessionId);
  expect(detail.status).toBe("waiting");
  const pending = clarificationSchema.parse(detail.turns.at(-1)?.clarification);
  expect((await (await eventsGET(req("/"), params(run.runId))).text())).toContain(pending.id);
  return { run, pending };
}

it("带文件只答第二题，保持题目和选项归属，不继承上一轮经营数据或未选文件",
  /** 从门店范围收窄到本轮文件，拒绝错题、复用、跨会话和过度授权。 */
  async (): Promise<void> => {
    const { run, pending } = await waiting({ message: "旧门店秘密值86753" });
    const sessionId = run.sessionId;
    const file = await saveWorkspaceUpload(owner, shop, { sessionId },
      new File(["预约数\n173\n"], "本期预约.csv", { type: "text/csv" }), "session", randomUUID());
    const hidden = await saveWorkspaceUpload(owner, shop, { sessionId },
      new File(["会员专属"], "未选.csv", { type: "text/csv" }), "session", randomUUID());
    const input = { sessionId, message: "线上，只看午市", clarificationId: pending.id,
      workspaceFileIds: [file.id], evidenceScope: "selectedFiles", attachmentsOnly: false };
    const response = { questionId: pending.questionIds[1], text: "只看午市", choiceIds: [pending.choiceIds[1][0]] };
    const ctx = { params: Promise.resolve({ id: shop }) };
    for (const extra of [{ responses: [response, response] }, { responses: [{ ...response, choiceIds: pending.choiceIds[0] }] },
      { skip: true }, { responses: [{ ...response, questionId: randomUUID() }] }]) {
      expect((await POST(req("/", "POST", { ...input, ...extra }), ctx)).status).toBe(422);
    }
    const submission = { ...input, responses: [response] };
    const continued = await accept(submission);
    expect(await accept(submission, continued.requestId)).toEqual(continued);
    const job = await claim();
    expect(job.prompt).toContain("本期预约.csv");
    expect(job.prompt).not.toMatch(/86753|54321|未选.csv|会员专属/);
    expect(JSON.parse(job.prompt).已回答).toEqual([
      { position: 1, choices: [], text: "" },
      { position: 2, choices: ["线上"], text: "只看午市" },
    ]);
    const tools = await tool(job.access);
    expect(tools).toContain("open_workspace_file");
    expect(tools).not.toMatch(/get_store_overview|get_business_records/);
    await report(job, 1, started);
    expect(await tool(job.access, "open_workspace_file", { id: hidden.id })).toContain("请选择");
    expect(await tool(job.access, "open_workspace_file", { id: file.id })).toContain("173");
    expect(await tool(job.access, "get_business_records")).not.toContain("经营者填报");
    await report(job, 2, done);
    const detail = historyDetail(owner, shop, sessionId);
    expect(detail.turns).toHaveLength(2);
    const refs = withShopDb(
      /** 只有已成功打开的版本会成为本轮实际读取记录。 */
      (db: DatabaseSync): unknown => db.prepare("SELECT item FROM b1_workspace_turn_refs WHERE sessionId=? AND turnId=?")
        .all(sessionId, detail.turns[1].turnId ?? ""),
    );
    expect(refs).toEqual([{ item: file.id }]);
    expect(detail.turns[0].responded).toBe(true);
    expect((await POST(req("/", "POST", submission), ctx)).status).toBe(409);
  },
);

it("草稿版本与追问同时绑定，跳过保留原问题和选中文件且不能重复追问或放宽权限",
  /** 本次跳过完全由结构化字段表示，展示文字不会触发跳过。 */
  async (): Promise<void> => {
    const draftId = randomUUID();
    const file = await saveWorkspaceUpload(owner, shop, { draftId },
      new File(["a,b\n1,2\n"], "现场记录.csv", { type: "text/csv" }), "session", randomUUID());
    const { run, pending } = await waiting({ message: "只看预约表", draftId, workspaceFileIds: [file.id] });
    const sessionId = run.sessionId;
    expect(run.evidenceScope).toBe("selectedFiles");
    expect(getWorkspaceItem(owner, shop, { sessionId }, file.id).id).toBe(file.id);
    const next = { sessionId, message: "继续", clarificationId: pending.id, skip: true };
    const ctx = { params: Promise.resolve({ id: shop }) };
    expect((await POST(req("/", "POST", { ...next, evidenceScope: "store" }), ctx)).status).toBe(403);
    expect((await POST(req("/", "POST", { ...next, message: "跳过", skip: false }), ctx)).status).toBe(422);
    expect((await accept(next)).workspaceFileIds).toEqual([file.id]);
    const job = await claim();
    expect(job.prompt).toContain("只看预约表");
    expect(job.prompt).toContain(ask.questions[0].question);
    expect(job.prompt).toContain("现场记录.csv");
    expect(await tool(job.access)).not.toMatch(/ask_clarification|get_store_overview/);
    await report(job, 1, started);
    await report(job, 2, done);
  },
);

it("追问过期后不能消费，经营者仍可独立发问",
  /** 直接推进待答截止时刻，不改变已经发布的历史帧。 */
  async (): Promise<void> => {
    const { run, pending } = await waiting({ message: "比较预约" });
    const sessionId = run.sessionId;
    withShopDb(
      /** 模拟经营者超过一天后再次打开该会话。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b1_sessions SET pending=json_set(pending,'$.expiresAt',?) WHERE id=?")
          .run("2020-01-01T00:00:00.000Z", sessionId);
      },
    );
    expect(historyDetail(owner, shop, sessionId).status).toBe("expired");
    const next = { sessionId, message: "本周客流" }, ctx = { params: Promise.resolve({ id: shop }) };
    expect((await POST(req("/", "POST", { ...next, clarificationId: pending.id, skip: true }), ctx)).status).toBe(409);
    expect((await accept(next)).status).toBe("accepted");
  },
);

it("设备退出后既有诊断流停止发送结果",
  /** 登录校验周期结束后即使上游有新帧也不得交付给已登出设备。 */
  async (): Promise<void> => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const response = guardChatEvents(req("/events"), new Response(readable));
    const reader = response.body!.getReader(), first = reader.read();
    await writer.write(new Uint8Array([1]));
    expect((await first).value).toEqual(new Uint8Array([1]));
    clock.mockReturnValue(7000);
    vi.spyOn(shopHttp, "shopIdentity").mockImplementation(
      /** 账户退出在授权层返回未登录。 */
      (): never => { throw new shopHttp.ShopError(401, "已退出"); },
    );
    const next = reader.read();
    await writer.write(new Uint8Array([2]));
    expect((await next).done).toBe(true);
  },
);
