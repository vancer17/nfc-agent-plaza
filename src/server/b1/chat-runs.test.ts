// @vitest-environment node
/** B1 真实路由与临时门店库联测。仅替换登录上下文，验证授权、受理、追问、失租及断线恢复。 */
import { productHeader } from "@/domain/b1/analysis";
import { fixtureProcessorId } from "@/test/b1-processor";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import ExcelJS from "exceljs";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { GET as getReport } from "@/app/api/merchant/shops/[id]/diagnosis/chat/report/route";
import { POST as repair } from "@/app/api/merchant/shops/[id]/diagnosis/chat/report/repair/route";
import { POST as execute } from "@/app/api/internal/b1/execution/route";
import { POST as analysis } from "@/app/api/internal/b1/analysis/route";
import { POST as submitGroup } from "@/app/api/merchant/diagnosis/chat/runs/route";
import { GET as groupEvents } from "@/app/api/merchant/diagnosis/chat/runs/[runId]/events/route";
import { POST as storePost } from "@/app/api/b1/store-tools/route";
import { POST, GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/route";
import { DELETE } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/route";
import { GET as eventsGET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/runs/[runId]/events/route";
import { clientRunSchema, clarificationSchema, type Clarification, type ClientRun } from "@/domain/b1/chat";
import {
  executionLimits, imageResponseSchema, jobSchema, storeToolHeader,
  type ExecutionRequest, type Job, type RunReport,
} from "@/domain/b1/execution";
import { createShop, withShopDb } from "@/server/shops/store";
import * as shopHttp from "@/server/shops/http";
import * as conversion from "./document-conversion";
import { shareWorkspaceItem, getWorkspaceAttachments, getWorkspaceItem, insertWorkspaceNote, workspaceSchema, saveWorkspaceUpload } from "./workspace-store";
import { deleteHistory, historyDetail } from "./history";
import { seedLegacyWaiting } from "./legacy-waiting.fixture";
import { findRun } from "./chat-runs";
import { readRun } from "./chat-store";
import { storeExports } from "./analysis-export";
import { claimJob } from "./chat-execution";
import { diagnosisCapabilities } from "./capabilities";
import type { Supplement } from "@/domain/b1/supplement";
import { seedLegacySupplement, seedSupplement } from "@/test/b1-supplement";
import { cleanupSnapshots } from "./run-snapshot";
import { guardChatEvents } from "./chat-events-http";
import { groupPageScope } from "./group-scope";

vi.mock("@/server/merchant-context",
  /** 测试使用固定的经营者，授权仍由真实门店库核对。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

const owner = "runs-owner", base = "https://example.test", token = randomBytes(32).toString("hex");
let dir: string, shop: string, processorId: string;
beforeEach(
  /** 每例独立初始化业务库，不加载本机模型或经营数据。 */
  (): void => {
    dir = mkdtempSync(join(tmpdir(), "b1-runs-"));
    vi.stubEnv("SHOP_DATA_DIR", dir);
    vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
    vi.stubEnv("B1_WORKER_TOKEN", token);
    processorId = fixtureProcessorId();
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

/** 以实际资料版本写入接口创建可检索的笔记，测试不依赖笔记整理服务。 */
function seedNote(note: Parameters<typeof insertWorkspaceNote>[3]): { id: string } {
  return withShopDb(
    /** 在隔离门店库中登记可供当前业务轮次复查的版本。 */
    (db: DatabaseSync): { id: string } => {
      workspaceSchema(db);
      return { id: insertWorkspaceNote(db, owner, shop, note) };
    },
  );
}

/** 组装来自工作台页面的请求，默认按一次独立提交分配业务编号。 */
function req(path: string, method: string = "GET", data?: object, requestId: string = randomUUID()): Request {
  return new Request(base + path, { method, headers: { Origin: base, "X-B1-Request-Id": requestId },
    body: data && JSON.stringify("message" in data ? { processorId, ...data } : data) });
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
    expect((await claim()).native?.resume?.threadId).toBe(started.thread);
  },
);

it("紧邻回答中的建议和自然提问可以接话，忽略反问换题不进入等待状态",
  /** 按真实执行协议提交普通正文，确认只派发新的问题与恢复键，历史展示不截断。 */
  async (): Promise<void> => {
    const { sessionId } = await accept({ message: "给两条建议" });
    const first = await claim();
    await report(first, 1, started);
    const answer = "第一条调整菜单。\n第二条增加晚市排班。";
    await report(first, 2, { kind: "done", text: answer });
    await accept({ sessionId, message: "第二条怎么做？" });
    const second = await claim();
    expect(second.native?.resume).toEqual({ key: first.native?.key, threadId: started.thread });
    expect(second.native?.key).not.toBe(first.native?.key);
    expect(JSON.parse(second.prompt)).toMatchObject({ 问题: "第二条怎么做？" });
    expect(second.prompt).not.toMatch(/上次回答|调整菜单|给两条建议/);
    await report(second, 1, started);
    const followup = "可以先错峰。\n" + "具体方案。".repeat(2400) + "现在晚市有几位店员？";
    await report(second, 2, { kind: "done", text: followup });
    expect(historyDetail(owner, shop, sessionId).turns.at(-1)?.answer).toBe(followup);
    await accept({ sessionId, message: "先看会员" });
    const third = await claim();
    expect(third.native?.resume).toEqual({ key: second.native?.key, threadId: started.thread });
    expect(JSON.parse(third.prompt)).toMatchObject({ 问题: "先看会员" });
    expect(third.prompt).not.toContain("可以先错峰");
    expect(third.prompt).not.toContain("调整菜单");
  },
);

it("店主直接回复缺少的数字即可接着计算，聊天内容不成为门店填报",
  /** 核对续聊上下文，原生计算活动和对话中的数字均不得写入门店记录。 */
  async (): Promise<void> => {
    const question = "昨天成交额 12000 元，平均一单多少钱？";
    const { sessionId } = await accept({ message: question });
    const first = await claim();
    await report(first, 1, started);
    const followup = "昨天一共有多少笔已支付订单？";
    await report(first, 2, { kind: "done", text: followup });
    const message = "查了下，80 单。";
    await accept({ sessionId, message });
    const second = await claim();
    expect(second.native?.resume?.key).toBe(first.native?.key);
    expect(JSON.parse(second.prompt)).toMatchObject({ 问题: message });
    expect(second.prompt).not.toContain(followup);
    await report(second, 1, started);
    await report(second, 2, { kind: "activity", operation: "exec_command", callId: randomUUID() });
    await report(second, 3, { kind: "done", text: "按你给的数字，平均一单 150 元。" });
    await accept({ message: "查店里登记的订单。" });
    const other = await claim();
    await report(other, 1, started);
    expect(other.prompt).not.toContain(message);
    expect(JSON.parse(await tool(other.access, "get_business_records"))).toMatchObject({ data: { 经营者填报: [] } });
  },
);

it.each(["模型接收方", "旧记录", "地点标注"])("%s 变化或受限时跳过整轮背景",
  /** 原文、回答和派发凭据均不能由同一业务会话号自动恢复。 */
  async (scenario: string): Promise<void> => {
    const location = scenario === "地点标注" ? { label: "临时位置", latitude: 23, longitude: 116 } : undefined;
    const { sessionId } = await accept({ message: "上轮私有提问", location });
    const first = await claim();
    await report(first, 1, started);
    await report(first, 2, done);
    if (scenario === "模型接收方") {
      vi.stubEnv("B1_RESPONSES_URL", "https://fixture.test/second");
      processorId = z.string().parse(diagnosisCapabilities().processor?.id);
    } else if (scenario === "旧记录") {
      withShopDb(
        /** 模拟同库升级，旧问答尚未记录可续依据。 */
        (db: DatabaseSync): void => { db.prepare("DELETE FROM b1_session_context WHERE session=?").run(sessionId); },
      );
    }
    await accept({ sessionId, message: "继续" });
    expect((await claim()).prompt).not.toMatch(/上次提问|上次回答|临时位置|上轮私有提问/);
  },
);

it.each(["领取前", "外发前"])("来源在第三轮%s更正时，第二轮没调工具也不得重发派生回答",
  /** 第一轮通过检索打开旧版，第二轮仅解释旧答，第三轮仍须核实原件版本。 */
  async (when: string): Promise<void> => {
    const note = { noteId: randomUUID(), title: "营业说明", revision: 1, markdown: "旧版营业时间" };
    const file = seedNote(note);
    const { sessionId } = await accept({ message: "看营业时间" });
    const first = await claim();
    await report(first, 1, started);
    expect(await tool(first.access, "open_workspace_file", { id: file.id })).toContain("旧版营业时间");
    await report(first, 2, { kind: "done", text: "这份说明有晚市安排。" });
    await accept({ sessionId, message: "展开说说" });
    const second = await claim();
    expect(second.native?.resume?.key).toBe(first.native?.key);
    await report(second, 1, started);
    await report(second, 2, { kind: "done", text: "旧资料衍生结论。" });
    await accept({ sessionId, message: "再说说" });
    const revision = { ...note, revision: 2, markdown: "调整营业时间" };
    if (when === "领取前") seedNote(revision);
    const third = await claim();
    if (when === "领取前") {
      expect(third.native?.resume).toBeUndefined();
      expect(third.prompt).not.toMatch(/旧资料衍生结论|展开说说/);
      await report(third, 1, started);
      await report(third, 2, done);
      expect(historyDetail(owner, shop, sessionId).status).toBe("done");
    } else {
      expect(third.native?.resume?.key).toBe(second.native?.key);
      await report(third, 1, started);
      seedNote(revision);
      await report(third, 2, { kind: "sending", sequence: 1, bodyBytes: 100, imageBytes: 0, images: [] });
      expect(historyDetail(owner, shop, sessionId).turns.at(-1)?.errorCode).toBe("source_unavailable");
    }
  },
);

it.each(["store", "selectedFiles"])("仅附件轮次改变文件清单或切换到 %s 时不继承上轮问题与回答",
  /** 同一份材料仍在会话中，范围变化时不从可见历史恢复上一轮结论。 */
  async (evidenceScope: string): Promise<void> => {
    const draftId = randomUUID();
    const ids = [];
    for (const title of ["上月", "本月"]) {
      ids.push((await saveWorkspaceUpload(owner, shop, { draftId }, new File(["记录"], title + ".txt"), "session", randomUUID())).id);
    }
    const { sessionId } = await accept({ draftId, message: "上轮限定内容", workspaceFileIds: ids, evidenceScope: "selectedFiles" });
    const first = await claim();
    await report(first, 1, started);
    await report(first, 2, done);
    await accept({ sessionId, message: "本轮", workspaceFileIds: evidenceScope === "store" ? ids : [ids[0]], evidenceScope });
    expect((await claim()).prompt).not.toMatch(/上次提问|上次回答|上轮限定内容/);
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

it("默认两期为空时，概况仍能发现完整历史周，明确限定当天的取数不会回退",
  /** 从实际保存的全周营业额，经隔离快照和 MCP 目录取得区间，只有显式按区间查数才能取得金额。 */
  async (): Promise<void> => {
    const asOf = "2026-12-28T12:09:46.000Z", cutoff = "2026-12-28T20:09:46.000+08:00";
    seedSupplement(shop, "lastWeek", "2026-12-21T12:09:46.000Z", {
      scope: "全店", estimated: false, saveToShop: true, metrics: [{ label: "营业额", unit: "元", current: 1736, previous: 2000 }],
    });
    await accept({ message: "分析一下门店营业额，看看有哪些改善机会。", asOf });
    const job = await claim();
    await report(job, 1, started);
    const today = { 开始: "2026-12-28T00:00:00.000+08:00", 结束: cutoff };
    const prior = { 开始: "2026-12-21T00:00:00.000+08:00", 结束: "2026-12-21T20:09:46.000+08:00" };
    const current = await tool(job.access, "get_business_records");
    const previous = await tool(job.access, "get_business_records", { start: prior.开始, end: prior.结束 });
    for (const reply of [current, previous]) expect(JSON.parse(reply)).toMatchObject({ data: { 经营者填报: [] } });
    const overview: unknown = JSON.parse(await tool(job.access, "get_store_overview"));
    const item = { 范围: "全店", 指标: "营业额", 单位: "元", 来源: "按记录填报", 本期: "无重叠", 对比期: "无重叠" };
    const week = "2026-12-14T00:00:00.000+08:00";
    const intervals = [
      { ...item, 统计时段: "2026年12月14日至2026年12月20日（含首尾两天）", 开始: week, 结束: prior.开始 },
      { ...item, 统计时段: "2026年12月7日至2026年12月13日（含首尾两天）", 开始: "2026-12-07T00:00:00.000+08:00", 结束: week },
    ];
    expect(overview).toMatchObject({
      data: { 统计截止时间: cutoff },
      coverage: { asOf: cutoff, 时区: "北京时间" }, sourceRefs: [{ asOf: cutoff }], truncated: false,
    });
    const interval = z.looseObject({ 开始: z.string(), 结束: z.string() });
    const store = z.object({ 填报区间: z.array(interval) });
    const { data } = z.object({ data: z.object({ 可用数据: z.array(store) }) }).parse(overview);
    const actual = data.可用数据[0].填报区间;
    expect(actual).toEqual(intervals);
    expect(job.instructions).not.toMatch(/2026|本期|对比期/);
    expect(job.prompt).not.toMatch(/1736|填报区间/);
    expect(JSON.parse(job.prompt)).toMatchObject({ 时区: "北京时间", 统计截止: cutoff, 工具默认区间: { 本期: today, 对比期: prior } });
    expect(JSON.parse(current)).toMatchObject({ coverage: { 查询时段: today } });
    expect(JSON.parse(previous)).toMatchObject({ coverage: { 查询时段: prior } });
    for (const [i, range] of actual.entries()) {
      const reply = await tool(job.access, "get_business_records", { start: range.开始, end: range.结束 });
      expect(JSON.parse(reply)).toMatchObject({ data: { 经营者填报: [{
        指标: "营业额", 数值: i === 0 ? 1736 : 2000, 开始: range.开始, 结束: range.结束,
      }] } });
    }
    await report(job, 2, done);
    await accept({ message: "只看 12 月 28 日当天的营业额。", asOf });
    const next = await claim();
    await report(next, 1, started);
    const exact = await tool(next.access, "get_business_records", { start: "2026-12-27T16:00:00Z", end: asOf });
    expect(JSON.parse(exact)).toMatchObject({
      status: "unavailable", data: { 经营者填报: [], 顾客反馈: null, 会员: null, 评价任务: null },
      coverage: { 查询时段: today, 按日汇总: null, 门店: [{ 经营者填报: "仅其他时段有填报" }] },
      limitations: expect.arrayContaining([expect.stringContaining("无法判断有无反馈")]),
    });
    await report(next, 2, done);
  },
);

it("概况跨页读取同一快照，不能跨轮继续使用上一轮的凭据",
  /** 同时刻的多条填报逐笔核对，不丢失并列项，第一份回执之后真实保存的记录不进入后续页面。 */
  async (): Promise<void> => {
    const asOf = "2026-12-28T12:09:46.000Z";
    const metrics = [];
    for (let i = 0; i < 40; i++) metrics.push({ label: "渠道".repeat(45) + i, unit: "笔", current: i, previous: i });
    const saved = { scope: "门店".repeat(60), estimated: true, saveToShop: true };
    seedSupplement(shop, "week", asOf, { ...saved, metrics });
    await accept({ message: "核对保存的各渠道资料", asOf });
    const job = await claim();
    await report(job, 1, started);
    const page = z.object({
      truncated: z.boolean(), status: z.string(),
      data: z.object({ 下一页: z.string().optional(), 可用数据: z.array(z.object({
        填报区间: z.array(z.object({ 指标: z.string(), 本期: z.string(), 对比期: z.string(), 来源: z.literal("商家估算") })),
      })) }),
    });
    const seen = new Set<string>();
    let cursor: string | undefined, original: string | undefined;
    do {
      const text = await tool(job.access, "get_store_overview", { cursor });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(executionLimits.receiptBytes);
      const { data, truncated, status } = page.parse(JSON.parse(text));
      expect(truncated).toBe(true);
      expect(status).toBe("partial");
      for (const interval of data.可用数据[0].填报区间) {
        const identity = [interval.指标, interval.本期, interval.对比期].join("/");
        expect(seen.has(identity)).toBe(false);
        seen.add(identity);
      }
      cursor = data.下一页;
      if (!original) {
        original = cursor;
        expect(original).toBeTruthy();
        seedSupplement(shop, "week", asOf, { ...saved, metrics: [{ label: "后来保存", unit: "笔", current: 99 }] });
        expect(await tool(job.access, "get_store_overview", { cursor: cursor + "x" })).toContain("续页凭据无效");
      }
    } while (cursor);
    expect(seen.size).toBe(80);
    for (const { label } of metrics) {
      expect(seen.has(label + "/完整落入/无重叠")).toBe(true);
      expect(seen.has(label + "/无重叠/完整落入")).toBe(true);
    }
    await report(job, 2, done);
    await accept({ message: "重新核对", asOf });
    const next = await claim();
    await report(next, 1, started);
    expect(await tool(next.access, "get_store_overview", { cursor: original })).toContain("续页凭据无效");
    await report(next, 2, done);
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
      seedSupplement(id, "week", asOf, {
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
    expect(job.instructions).not.toContain(asOf);
    expect(job.prompt).not.toContain("本店概况");
    expect(await tool(job.access)).not.toContain("ask_clarification");
    expect(job.instructions).not.toContain(question.message);
    expect(JSON.parse(job.prompt)).toMatchObject({ 问题: question.message, 已跳过: false, 统计截止: "2026-05-20T12:00:00.000+08:00" });
    await report(job, 1, started);
    /** 跨店可以复算授权数字，不因此取得原件、转换或归档权限。 */
    function compute(fileIds: string[]): Promise<Response> {
      return analysis(new Request(base + "/api/internal/b1/analysis", {
        method: "POST", headers: { Authorization: "Bearer " + token, [storeToolHeader]: job.access },
        body: JSON.stringify({ callId: randomUUID(), fileIds, bytes: 15, digest: "b".repeat(64), action: { op: "start" } }),
      }));
    }
    expect((await compute([])).status).toBe(403);
    expect((await compute([randomUUID()])).status).toBe(403);
    const records = await tool(job.access, "get_business_records");
    for (const value of ["一店样本", "二店样本", "321", "234"]) expect(records).toContain(value);
    expect(records).not.toMatch(/外部店铺|912345/);
    save(shop, 654);
    expect(await tool(job.access, "get_business_records")).toBe(records);
    expect(await tool(job.access)).not.toMatch(/open_workspace_file|generate_report|propose_operating_note|locate_store|discover_store_surroundings|search_nearby_by_category|investigate_store_area/);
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

it("地图工具区分定位、无关键词概览和定向检索。无效参数不发请求也不登记调查",
  /** 通过真实 MCP 核对工具目录、参数、调用复用、独立地点检索和经营者看到的进度。 */
  async (): Promise<void> => {
    vi.stubEnv("B1_OSM_FALLBACK", "1");
    vi.stubEnv("B1_PHOTON_URL", "https://store-discovery.invalid");
    for (const key of ["B1_BAIDU_SERVER_AK", "B1_AMAP_WEB_KEY", "AMAP_WEB_SERVICE_KEY", "AMAP_MAPS_API_KEY", "B1_TENCENT_MAP_KEY", "TENCENT_MAP_KEY"]) vi.stubEnv(key, "");
    const calls: URL[] = [];
    const external = vi.spyOn(globalThis, "fetch").mockImplementation(
      /** 概览取到真实格式的命名地点，随后按指定名称查询没有匹配点位。 */
      async (url: RequestInfo | URL): Promise<Response> => {
        if (!(url instanceof URL)) throw new Error("预期地图请求地址。");
        calls.push(url);
        const coordinates = [Number(url.searchParams.get("lon")), Number(url.searchParams.get("lat"))];
        return Response.json({ features: url.pathname === "/reverse" ? [{
          geometry: { coordinates },
          properties: { name: "测试地点", osm_type: "W", osm_id: 123, osm_key: "building", osm_value: "yes" },
        }] : [] });
      },
    );
    const run = await accept({ message: "帮我摸一下周边圈子，看看有没有要改的",
      location: { label: "测试入口", latitude: 31, longitude: 120 } });
    const job = await claim();
    await report(job, 1, started);
    const directory = await tool(job.access);
    expect(directory).toContain('"name":"locate_store"');
    expect(directory).toContain('"name":"discover_store_surroundings"');
    expect(directory).toContain('"name":"investigate_store_area"');
    expect(directory).toContain('"name":"search_nearby_by_category"');
    expect(await tool(job.access, "search_nearby_by_category", { keyword: "建筑" })).toContain("osmTags");
    for (const input of [{}, { keyword: "  " }]) {
      expect(await tool(job.access, "investigate_store_area", input)).toContain("keyword");
    }
    expect(await tool(job.access, "locate_store", { keyword: "测试地点" })).toContain("keyword");
    expect(await tool(job.access, "discover_store_surroundings", { keyword: "测试地点" })).toContain("keyword");
    const pin = await tool(job.access, "locate_store");
    expect(pin).toContain("尚未检索周边");
    expect(external).not.toHaveBeenCalled();
    const nearby = await tool(job.access, "discover_store_surroundings");
    expect(JSON.parse(nearby)).toMatchObject({ status: "ready", coverage: { totalPlaces: 1, returnedPlaces: 1 },
      data: { radiusMeters: 800, places: [{ name: "测试地点" }] } });
    expect(nearby).not.toContain('"keyword"');
    expect(calls[0].pathname).toBe("/reverse");
    expect(calls[0].searchParams.get("radius")).toBe("0.8");
    expect(calls[0].searchParams.has("osm_tag")).toBe(false);
    expect(calls[0].searchParams.has("q")).toBe(false);
    expect(await tool(job.access, "discover_store_surroundings")).toEqual(nearby);
    const empty = await tool(job.access, "investigate_store_area", { keyword: " 其他地点 " });
    expect(JSON.parse(empty)).toMatchObject({ status: "ready", coverage: { totalPlaces: 0, returnedPlaces: 0 },
      data: { keyword: "其他地点", places: [] } });
    expect(calls[1].searchParams.get("q")).toBe("其他地点");
    expect(await tool(job.access, "investigate_store_area", { keyword: "其他地点" })).toEqual(empty);
    const category = await tool(job.access, "search_nearby_by_category", { keyword: "建筑", osmTags: ["building"] });
    expect(JSON.parse(category)).toMatchObject({
      data: { keyword: "建筑", places: [{ name: "测试地点", category: "building:yes" }] },
    });
    expect(calls[2].searchParams.get("osm_tag")).toBe("building");
    expect(calls[2].searchParams.has("q")).toBe(false);
    expect(external).toHaveBeenCalledTimes(3);
    await report(job, 2, done);
    const turn = historyDetail(owner, shop, run.sessionId).turns[0];
    expect(turn.fieldEvidence).toHaveLength(4);
    expect(turn.fieldEvidence?.[3]).toMatchObject({ places: [{ category: "building:yes" }] });
    expect(turn.progress).toEqual(expect.arrayContaining([
      { kind: "tool", text: "正在核对门店位置" }, { kind: "tool", text: "正在查找周边地点" },
      { kind: "tool", text: "正在检索周边的「其他地点」" },
    ]));
  },
);

it("单店诊断主动取得最小门店概况，误调旧工具不会结束任务或产生追问",
  /** 核对精确字段、真实 MCP 目录与错误回执，随后仍能核对门店并正常完成。 */
  async (): Promise<void> => {
    withShopDb(
      /** 用不应随概况发送的地址检查字段边界。 */
      (db: DatabaseSync): void => {
        db.prepare(`UPDATE shops SET config=json_set(config, '$.merchant.businessHours','07:00-20:00',
          '$.merchant.description','商务住宿', '$.merchant.address','测试地址不可带入') WHERE id=?`).run(shop);
      },
    );
    const run = await accept({ message: "现在我的门店环境是这种的，有没有改善的方法" });
    const job = await claim();
    expect(JSON.parse(job.prompt).本店概况).toEqual({
      店名: "一店样本", 经营品类: "酒店", 营业时间: "07:00-20:00", 简介: "商务住宿",
    });
    expect(job.prompt).not.toContain("测试地址不可带入");
    await report(job, 1, started);
    expect(await tool(job.access)).not.toMatch(/ask_clarification|request_user_input/);
    expect(await tool(job.access, "ask_clarification", ask)).toMatch(/not found|unknown tool/i);
    expect(await tool(job.access, "get_store_overview")).toContain("一店样本");
    await report(job, 2, done);
    const stream = await (await eventsGET(req("/"), params(run.runId))).text();
    expect(stream).toContain('"type":"done"');
    expect(stream).not.toMatch(/clarification|waiting/);
    expect(historyDetail(owner, shop, run.sessionId).status).toBe("done");
  },
);

/** 从当前历史恢复一项已持久化的多题追问。 */
async function waiting(input: object, legacy?: Supplement): Promise<{ run: ClientRun; pending: Clarification }> {
  const run = await accept(input);
  if (legacy) seedLegacySupplement(run.runId, legacy);
  const job = await claim();
  await report(job, 1, started);
  seedLegacyWaiting(job.runId, ask);
  expect(await tool(job.access)).toBe("已撤权");
  await report(job, 2, done, 403);
  const detail = historyDetail(owner, shop, run.sessionId);
  expect(detail.status).toBe("interrupted");
  expect(detail.turns.at(-1)?.responded).toBe(true);
  const pending = clarificationSchema.parse(detail.turns.at(-1)?.clarification);
  const stream = await (await eventsGET(req("/"), params(run.runId))).text();
  expect(stream).toContain('"code":"clarification_retired"');
  expect(stream).not.toContain('"type":"clarification"');
  expect(stream).not.toContain(pending.id);
  return { run, pending };
}

it("旧追问未到期也可在原会话直接发问，不继承旧图片、问题和授权",
  /** 旧轮保持只读，接收新轮后过时的答复不能再消费。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), id = await uploadPicture(draftId, "red");
    const { run, pending } = await waiting({ draftId, message: "门口摆设", workspaceFileIds: [id], imageFileIds: [id] });
    const next = await accept({ sessionId: run.sessionId, message: "午市客流如何" });
    expect(next.workspaceFileIds).toEqual([]);
    const job = await claim();
    expect(job.images).toBeUndefined();
    expect(job.prompt).not.toMatch(/门口摆设|54321/);
    expect(JSON.parse(job.prompt).本店概况).toEqual({ 店名: "一店样本", 经营品类: "酒店" });
    await report(job, 1, started);
    await report(job, 2, done);
    const detail = historyDetail(owner, shop, run.sessionId);
    expect(detail).toMatchObject({ status: "done", turns: [
      { responded: true, clarification: { id: pending.id } }, { question: "午市客流如何", answer: done.text },
    ] });
    const late = { sessionId: run.sessionId, clarificationId: pending.id, skip: true, message: "跳过" };
    expect((await POST(req("/", "POST", late), { params: Promise.resolve({ id: shop }) })).status).toBe(409);
  },
);

it("本店追问新增附件时仍能同时查询门店和本次文件",
  /** 不带范围的正常补件沿用原有门店授权，无须另选或确认范围。 */
  async (): Promise<void> => {
    const { run, pending } = await waiting({ message: "核对本店预约" });
    const { sessionId } = run;
    const file = await saveWorkspaceUpload(owner, shop, { sessionId },
      new File(["预约数\n173\n"], "本期预约.csv", { type: "text/csv" }), "session", randomUUID());
    const continued = await accept({ sessionId, message: "附上表格", clarificationId: pending.id, workspaceFileIds: [file.id] });
    expect(continued.evidenceScope).toBe("store");
    const job = await claim();
    expect(JSON.parse(job.prompt)).toMatchObject({ 问题: "核对本店预约", 本店概况: { 店名: "一店样本" }, 选中文件: [{ id: file.id }] });
    await report(job, 1, started);
    expect(await tool(job.access, "get_store_overview")).toContain("一店样本");
    expect(await tool(job.access, "open_workspace_file", { id: file.id })).toContain("datasetId");
    await report(job, 2, done);
  },
);

it.each([undefined, "selectedFiles"])("旧追问补件的范围为 %s 时只答第二题，不继承上一轮经营数据或未选文件",
  /** 从门店范围收窄到本轮文件，拒绝错题、复用、跨会话和过度授权。 */
  async (evidenceScope: string | undefined): Promise<void> => {
    const { run, pending } = await waiting({ message: "旧门店秘密值86753" });
    const sessionId = run.sessionId;
    const file = await saveWorkspaceUpload(owner, shop, { sessionId },
      new File(["预约数\n173\n"], "本期预约.csv", { type: "text/csv" }), "session", randomUUID());
    const hidden = await saveWorkspaceUpload(owner, shop, { sessionId },
      new File(["会员专属"], "未选.csv", { type: "text/csv" }), "session", randomUUID());
    const input = { sessionId, message: "只看午市", clarificationId: pending.id, confirmedGoal: "统计预约数",
      workspaceFileIds: [file.id], evidenceScope, attachmentsOnly: false };
    const response = { questionId: pending.questionIds[1], text: "只看午市", choiceIds: [] };
    const ctx = { params: Promise.resolve({ id: shop }) };
    for (const extra of [{ responses: [response, response] }, { responses: [{ ...response, choiceIds: pending.choiceIds[0] }] },
      { skip: true }, { responses: [{ ...response, questionId: randomUUID() }] }, { evidenceScope: "selectedFiles", confirmedGoal: undefined },
      { responses: [{ ...response, choiceIds: [pending.choiceIds[1][0]] }] }]) {
      expect((await POST(req("/", "POST", { ...input, ...extra }), ctx)).status).toBe(422);
    }
    const submission = { ...input, responses: [response] };
    const continued = await accept(submission);
    expect(continued.evidenceScope).toBe("selectedFiles");
    expect(await accept(submission, continued.requestId)).toEqual(continued);
    const job = await claim();
    expect(job.instructions).not.toMatch(/86753|54321|本期预约\.csv|只看午市/);
    expect(job.prompt).toContain("本期预约.csv");
    expect(JSON.parse(job.prompt).问题).toBe("统计预约数");
    expect(job.prompt).not.toMatch(/86753|54321|未选.csv|会员专属|本店概况|一店样本/);
    expect(JSON.parse(job.prompt).已回答).toEqual([
      { position: 1, choices: [], text: "" },
      { position: 2, choices: [], text: "只看午市" },
    ]);
    const tools = await tool(job.access);
    expect(tools).toContain("open_workspace_file");
    expect(tools).not.toMatch(/get_store_overview|get_business_records|ask_clarification/);
    await report(job, 1, started);
    expect(await tool(job.access, "open_workspace_file", { id: hidden.id })).toContain("请选择");
    const catalog = await tool(job.access, "open_workspace_file", { id: file.id });
    const page = z.object({ data: z.object({ sheets: z.array(z.object({ datasetId: z.uuid() })) }) }).parse(JSON.parse(catalog));
    const { datasetId } = page.data.sheets[0];
    const fields = await tool(job.access, "describe_dataset", { datasetId });
    expect(JSON.parse(fields).data).not.toHaveProperty("sample");
    expect(JSON.parse(await tool(job.access, "describe_dataset", { datasetId, sampleFields: ["c1"] })).data.sample)
      .toEqual([{ c1: "173" }]);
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
    const { run, pending } = await waiting({ message: "只看预约表", draftId, workspaceFileIds: [file.id], evidenceScope: "selectedFiles" });
    const sessionId = run.sessionId;
    expect(run.evidenceScope).toBe("selectedFiles");
    expect(getWorkspaceItem(owner, shop, { sessionId }, file.id).id).toBe(file.id);
    const next = { sessionId, message: "继续", clarificationId: pending.id, skip: true };
    const ctx = { params: Promise.resolve({ id: shop }) };
    expect((await POST(req("/", "POST", { ...next, evidenceScope: "store" }), ctx)).status).toBe(403);
    expect((await POST(req("/", "POST", { ...next, message: "跳过", skip: false }), ctx)).status).toBe(422);
    const empty = { ...next, skip: false, workspaceFileIds: [file.id], responses: [] };
    expect((await POST(req("/", "POST", empty), ctx)).status).toBe(422);
    expect(await accept(next)).toMatchObject({ workspaceFileIds: [file.id], evidenceScope: "selectedFiles" });
    const job = await claim();
    expect(JSON.parse(job.prompt)).toMatchObject({ 问题: "只看预约表", 本轮补充: next.message, 已跳过: true });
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

it("仅附件通过真实 MCP 核对第二页取消率，复用同轮结果并回看已引用的准确版本",
  /** 首页和未选资料各含干扰值，页签目录不算实读，临时表与业务结果的生命周期彼此独立。 */
  async (): Promise<void> => {
    const draftId = randomUUID();
    const book = new ExcelJS.Workbook();
    book.addWorksheet("首页").addRows([["预约", "取消"], [982671, 98765]]);
    book.addWorksheet("预约明细").addRows([
      ["日期", "渠道", "预约", "取消"], ["2026-11-23", "线上", 50, 4], ["2026-11-23", "门店", 30, 2],
      ["2026-11-30", "线上", 60, 8], ["2026-11-30", "门店", 40, 2],
    ]);
    book.addWorksheet("编码说明").addRows([["名称", "单位"], ["取消", "笔"]]);
    book.addWorksheet("公式页").addRows([["公式"], [{ formula: "1+1", result: 2 }]]);
    const file = await saveWorkspaceUpload(owner, shop, { draftId },
      new File([await book.xlsx.writeBuffer()], "预约.xlsx"), "session", randomUUID());
    seedNote({ noteId: randomUUID(), title: "预约秘密", revision: 1, markdown: "892317" });
    const run = await accept({ draftId, message: "比较两周取消率", workspaceFileIds: [file.id], evidenceScope: "selectedFiles",
      period: "lastWeek", asOf: "2026-12-08T04:00:00.000Z" });
    const job = await claim();
    expect(await tool(job.access)).not.toMatch(/get_store_overview|locate_store|discover_store_surroundings|search_nearby_by_category|investigate_store_area|inspect_field_photo|propose_operating_note/);
    expect(JSON.parse(job.prompt)).toMatchObject({ 工具默认区间: { 适用: "compare_periods" } });
    expect(job.prompt).not.toMatch(/统计截止|可用数据|填报区间/);
    await report(job, 1, started);
    const search = await tool(job.access, "search_workspace", { query: "预约" });
    expect(search).toContain("预约.xlsx");
    expect(search).not.toMatch(/预约秘密|892317/);
    const opened = await tool(job.access, "open_workspace_file", { id: file.id });
    const catalog = z.object({ data: z.object({ sheets: z.array(z.object({ sheet: z.string(), datasetId: z.uuid().optional() })) }) })
      .parse(JSON.parse(opened));
    expect(catalog.data.sheets).toHaveLength(4);
    expect(JSON.parse(opened).data).not.toHaveProperty("sample");
    expect(await tool(job.access, "cite_sources", { ids: [file.id] })).toContain("只能引用");
    const { datasetId } = catalog.data.sheets[1];
    const fields = await tool(job.access, "describe_dataset", { datasetId });
    expect(fields).toContain("渠道");
    expect(JSON.parse(fields).data).not.toHaveProperty("sample");
    expect(fields).not.toMatch(/982671|98765|892317/);
    const args = { datasetId, periodField: "c1", groupBy: ["c2"], metric: { kind: "ratioOfSums", numerator: "c4", denominator: "c3" } };
    const result = await tool(job.access, "compare_periods", args, "compare");
    const { resultId } = z.object({ resultId: z.uuid() }).parse(JSON.parse(result));
    expect(JSON.parse(result)).toMatchObject({
      status: "ready", sourceRefs: [{ fileId: file.id, version: 1, sheet: "预约明细", datasetId }],
      data: { total: {
        previous: { numerator: 6, denominator: 80, value: 7.5 }, current: { numerator: 10, denominator: 100, value: 10 },
        change: 2.5, numeratorChange: 4,
      }, groups: [{ group: { c2: "线上" }, numeratorChange: 4 }, { group: { c2: "门店" }, numeratorChange: 0 }] },
    });
    expect(await tool(job.access, "compare_periods", { ...args, includeTotals: true,
      previous: { start: "2026-11-23T00:00:00+08:00", end: "2026-11-30T00:00:00+08:00" },
      current: { start: "2026-11-30T00:00:00+08:00", end: "2026-12-07T00:00:00+08:00" },
    })).toBe(result);
    expect(await tool(job.access, "cite_sources", { ids: [resultId, randomUUID()] })).toContain("只能引用");
    const spec = { title: "预约渠道比较", sections: [{ resultId, chart: "bar", note: "核对线上渠道。" }] };
    const first = "取消率从 7.5% 升到 10%。";
    await report(job, 2, { kind: "delta", text: first });
    const delivery = await tool(job.access, "generate_report", spec);
    expect(JSON.parse(delivery)).toMatchObject({ preview: true, downloads: ["PDF", "Excel 明细", "Word"] });
    const { reportId, summary } = z.object({ reportId: z.uuid(), summary: z.string() }).parse(JSON.parse(delivery));
    expect(summary).toContain("7.5%");
    expect(summary).not.toContain("核对线上渠道。");
    expect(await tool(job.access, "generate_report", spec)).toEqual(delivery);
    expect(await tool(job.access, "generate_report", { ...spec, title: "替换报告" })).toContain("已生成");
    expect(JSON.parse(await tool(job.access, "cite_sources", { ids: [resultId] }))).toEqual({ confirmed: 2, added: 2 });
    const second = "多出的取消都来自线上渠道。";
    await report(job, 3, { kind: "delta", text: second });
    expect(historyDetail(owner, shop, run.sessionId).turns[0]).toMatchObject({
      answer: first + second, report: { artifactId: reportId, summary },
    });
    const answer = first + second + "建议先看看这些订单在什么环节取消。";
    await report(job, 4, { kind: "done", text: answer });
    expect(await tool(job.access, "compare_periods", args)).toBe("已撤权");
    const [turn] = historyDetail(owner, shop, run.sessionId).turns;
    expect(turn.sources).toMatchObject([
      { id: file.id, stage: "cited" }, { sheet: "预约明细", stage: "read" },
      { resultId, stage: "cited", sheet: "预约明细", version: 1, metric: expect.stringContaining("取消") },
    ]);
    expect(turn.sources?.[2].details?.join(" ")).toContain("2.5");
    expect(turn.sources?.[0].limitations?.join(" ")).toContain("公式页");
    withShopDb(
      /** 归档结果可复核，单次调用缓存和原始工作表引用均已撤销。 */
      (db: DatabaseSync): void => {
        for (const table of ["b1_workspace_inputs", "b1_workspace_turn_refs"]) {
          expect(db.prepare("SELECT item FROM " + table + " WHERE sessionId=? AND turnId=?")
            .all(run.sessionId, turn.turnId ?? "")).toEqual([{ item: file.id }]);
        }
        expect(db.prepare("SELECT source FROM b1_run_citations WHERE run=? AND source=?")
          .get(run.runId, file.id)).toEqual({ source: file.id });
        expect(db.prepare("SELECT sum(used) n FROM b1_model_usage").get()?.n).toBe(1);
        expect(db.prepare("SELECT operation FROM b1_run_results WHERE run=? ORDER BY rowid").all(run.runId))
          .toEqual([{ operation: "describe_dataset" }, { operation: "compare_periods" }]);
        expect(db.prepare("SELECT id FROM b1_run_datasets WHERE run=?").all(run.runId)).toEqual([]);
        expect(db.prepare("SELECT call_id FROM b1_run_tools WHERE run=?").all(run.runId)).toEqual([]);
      },
    );
    const { sessionId } = run, turnId = z.uuid().parse(turn.turnId);
    const htmlId = z.uuid().parse(turn.report?.artifactId);
    expect(turn.report).toMatchObject({ title: spec.title, artifactId: reportId, version: 1, html: true, excel: true, summary });
    expect(turn.answer).toBe(answer);
    const replay = await (await eventsGET(req("/"), params(run.runId))).text();
    expect(replay).toContain('"type":"delta","text":"' + second + '"');
    expect(replay).toContain('"type":"answer","text":"' + answer + '"');
    expect(replay).toContain('"type":"done","text":"' + answer + '"');
    expect(replay).toContain('"summary":' + JSON.stringify(summary));
    const ctx = { params: Promise.resolve({ id: shop }) };
    /** 以同一条商户下载链接比较生成、修复和删除会话后的每种格式。 */
    function download(format: string): Promise<Response> {
      return getReport(req("/?sessionId=" + sessionId + "&turnId=" + turnId + "&format=" + format), ctx);
    }
    const html = await (await download("html")).text();
    expect(html).toContain("7.5%");
    expect(html).not.toMatch(/982671|892317|98765/);
    const workbook = Buffer.from(await (await download("xlsx")).arrayBuffer());
    expect(workbook.subarray(0, 2).toString()).toBe("PK");
    await cleanupSnapshots();
    expect(readdirSync(join(dir, "b1-runs"))).toEqual([]);
    withShopDb(
      /** 模拟单个已归档工作簿被移除，确保补件不需要临时页签或运行令牌。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("DELETE FROM b1_workspace_items WHERE turnId=? AND title=?").run(turnId, spec.title + ".xlsx").changes).toBe(1);
      },
    );
    expect(historyDetail(owner, shop, sessionId).turns[0].report).toMatchObject({ html: true, excel: false, missing: ["xlsx"] });
    expect((await download("xlsx")).status).toBe(404);
    expect(await (await eventsGET(req("/"), params(run.runId))).text()).toContain('"missing":["xlsx"]');
    expect((await repair(req("/", "POST", { sessionId: randomUUID(), turnId }), ctx)).status).toBe(404);
    expect((await repair(req("/", "POST", { sessionId, turnId, title: "篡改" }), ctx)).status).toBe(422);
    for (let i = 0; i < 2; i++) {
      const response = await repair(req("/", "POST", { sessionId, turnId }), ctx);
      expect(await response.json()).toEqual({ report: turn.report });
    }
    expect(await (await eventsGET(req("/"), params(run.runId))).text()).not.toContain('"missing":["xlsx"]');
    expect(Buffer.from(await (await download("xlsx")).arrayBuffer()).equals(workbook)).toBe(true);
    expect(await (await download("html")).text()).toBe(html);
    withShopDb(
      /** 截断主报告原件，保留登记及完整工作簿，验证按摘要恢复原 HTML。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b1_workspace_blobs SET bytes=? WHERE digest=(SELECT digest FROM b1_workspace_items WHERE id=?)")
          .run(Buffer.alloc(0), htmlId);
      },
    );
    expect(historyDetail(owner, shop, sessionId).turns[0].report).toMatchObject({
      html: false, excel: true, fileName: spec.title + ".xlsx", missing: ["html"],
    });
    expect((await download("html")).status).toBe(404);
    expect((await repair(req("/", "POST", { sessionId, turnId }), ctx)).status).toBe(200);
    expect(await (await download("html")).text()).toBe(html);
    expect(shareWorkspaceItem(owner, shop, { sessionId }, htmlId).scope).toBe("shop");
    await accept({ sessionId: run.sessionId, message: "再看这份资料", workspaceFileIds: [file.id], evidenceScope: "selectedFiles" });
    const fresh = await claim();
    expect(fresh.prompt).not.toContain(resultId);
    expect(fresh.prompt).not.toContain(datasetId);
    expect(fresh.native?.resume?.threadId).toBe(started.thread);
    expect(fresh.prompt).not.toMatch(/上次回答|上次核对的工作表/);
    await report(fresh, 1, started);
    expect(await tool(fresh.access, "describe_dataset", { datasetId })).toContain("本轮已打开");
    expect(await tool(fresh.access, "cite_sources", { ids: [resultId] })).toContain("只能引用");
    expect(await tool(fresh.access, "generate_report", spec)).toContain("本轮");
    await report(fresh, 2, { kind: "failed", reason: "runtime" });
    await accept({ sessionId: run.sessionId, message: "刚才那张表是哪一张？", evidenceScope: "store" });
    const followup = await claim();
    expect(followup.prompt).not.toMatch(/上次提问|上次回答|上次核对的工作表/);
    expect(followup.prompt).not.toContain(datasetId);
    await report(followup, 1, started);
    await report(followup, 2, done);
    await deleteHistory(owner, shop, run.sessionId);
    expect(await (await download("html")).text()).toBe(html);
    expect((await download("xlsx")).status).toBe(404);
    expect((await repair(req("/", "POST", { sessionId, turnId }), ctx)).status).toBe(404);
    expect(
      /** 共享报告未授权私有附件，不能经报告访问。 */
      (): unknown => getWorkspaceItem(owner, shop, { via: htmlId }, file.id),
    ).toThrow();
    withShopDb(
      /** 私有原件和持久化回执都跟随业务会话清除。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT id FROM b1_run_results WHERE id=?").get(resultId)).toBeUndefined();
        expect(db.prepare("SELECT id FROM b1_workspace_items WHERE id=?").get(file.id)).toBeUndefined();
      },
    );
  }, 30000,
);

it("同轮核算八份表格，报告独立于分批引用，越权批次回滚且补件仍可核对最后一节",
  /** 从原始 CSV 经真实 MCP 和数据库生成明细，跨过旧调用、引用和节数限制，检查重传与重开。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), workspaceFileIds: string[] = [];
    const outside = createShop(owner, { name: "另一家门店", category: "hotel" }).merchant.id;
    const foreign = await saveWorkspaceUpload(owner, outside, {}, new File(["金额\n3200"], "店外.csv"), "shop", randomUUID());
    for (let i = 1; i <= 8; i++) {
      const file = new File(["渠道,营业额\n堂食," + (7300 + i) + "\n外卖,20"], "分区" + i + ".csv");
      const uploaded = await saveWorkspaceUpload(owner, shop, { draftId }, file, "session", randomUUID());
      workspaceFileIds.push(uploaded.id);
    }
    const { sessionId, runId } = await accept({ draftId, workspaceFileIds, message: "逐区核算并制作渠道报告。" });
    const job = await claim();
    await report(job, 1, started);
    const sections: { resultId: string }[] = [];
    const ids = workspaceFileIds.slice(0, 7);
    for (const id of workspaceFileIds) {
      const lease = await internal({ op: "renew", runId, attempt: job.attempt, ticket: job.ticket });
      expect(await lease.json()).toEqual({ state: "running" });
      const opened = await tool(job.access, "open_workspace_file", { id });
      const { data } = z.object({ data: z.object({ sheets: z.array(z.object({ datasetId: z.uuid() })) }) }).parse(JSON.parse(opened));
      const result = await tool(job.access, "aggregate_dataset", {
        datasetId: data.sheets[0].datasetId, groupBy: ["c1"], metric: { kind: "sum", field: "c2" },
      });
      const section = z.object({ resultId: z.uuid() }).parse(JSON.parse(result));
      sections.push(section);
      if (sections.length <= 6) ids.push(section.resultId);
    }
    const title = "门店营业额分区与渠道核算";
    const receipt: unknown = JSON.parse(await tool(job.access, "generate_report", { title, sections }));
    expect(receipt).toMatchObject({ sectionCount: 8, preview: true, downloads: ["PDF", "Excel 明细", "Word"] });
    expect(receipt).not.toHaveProperty("resultIds");
    expect(ids).toHaveLength(13);
    const large = Array<string>(Math.ceil(executionLimits.toolInputBytes / ids[0].length)).fill(ids[0]);
    const oversized = await storePost(new Request(base + "/api/b1/store-tools", {
      method: "POST", headers: { [storeToolHeader]: job.access, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "cite_sources", arguments: { ids: large }, _meta: { callId: "batch" } } }),
    }));
    expect(oversized.status).toBe(413);
    expect(await tool(job.access, "cite_sources", { ids: [...ids, foreign.id] })).toContain("只能引用");
    const batch = { ids: [...ids, ids[0]] };
    const first = await tool(job.access, "cite_sources", batch, "batch");
    expect(JSON.parse(first)).toEqual({ confirmed: 13, added: 13 });
    expect(await tool(job.access, "cite_sources", batch, "batch")).toBe(first);
    expect(await tool(job.access, "cite_sources", { ids }, "batch")).toContain("已使用");
    expect(JSON.parse(await tool(job.access, "cite_sources", { ids }))).toEqual({ confirmed: 13, added: 0 });
    const more = { ids: [sections[6].resultId] };
    expect(JSON.parse(await tool(job.access, "cite_sources", more))).toEqual({ confirmed: 2, added: 1 });
    await report(job, 2, done);
    const [turn] = historyDetail(owner, shop, sessionId).turns;
    const turnId = z.uuid().parse(turn.turnId);
    expect(turn.sources).toHaveLength(16);
    const cited = new Set<string>();
    for (const source of turn.sources ?? []) if (source.stage === "cited") cited.add(source.id);
    expect(cited).toEqual(new Set([...ids, sections[6].resultId]));
    const ctx = { params: Promise.resolve({ id: shop }) };
    const url = "/?sessionId=" + sessionId + "&turnId=" + turnId + "&format=";
    const html = await (await getReport(req(url + "html"), ctx)).text();
    expect(html.match(/<section\b/g)).toHaveLength(8);
    expect(html).toContain("7308");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await (await getReport(req(url + "xlsx"), ctx)).arrayBuffer());
    expect(book.worksheets).toHaveLength(9);
    expect(book.worksheets[8].getCell("B3").value).toBe(7308);
    const replay = await (await eventsGET(req("/"), params(runId))).text();
    expect(replay.match(/"stage":"cited"/g)).toHaveLength(14);
    withShopDb(
      /** 第八节未被回答显式引用，补件只能由归档配方、计算回执及已读取的原件版本恢复。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("DELETE FROM b1_workspace_items WHERE sessionId=? AND turnId=? AND title=?")
          .run(sessionId, turnId, title + ".html").changes).toBe(1);
      },
    );
    expect((await repair(req("/", "POST", { sessionId, turnId }), ctx)).status).toBe(200);
    expect(await (await getReport(req(url + "html"), ctx)).text()).toBe(html);
    withShopDb(
      /** 仅有第八节的计算结果仍不足以恢复，实读记录缺失时拒绝重新发布。 */
      (db: DatabaseSync): void => {
        db.prepare("DELETE FROM b1_workspace_items WHERE sessionId=? AND turnId=? AND title=?").run(sessionId, turnId, title + ".html");
        expect(db.prepare("DELETE FROM b1_workspace_turn_refs WHERE sessionId=? AND turnId=? AND item=?")
          .run(sessionId, turnId, workspaceFileIds[7]).changes).toBe(1);
      },
    );
    expect((await repair(req("/", "POST", { sessionId, turnId }), ctx)).status).toBe(403);
    expect((await getReport(req(url + "html"), ctx)).status).toBe(404);
  }, 30000,
);

it.each(["续发", "终答"])("读取资料后修订笔记，工具重放及%s均不能使用未授权旧版",
  /** 搜索、正文、明确引用和缓存分别检查最新可见版本；查阅方法不塑造经营证据。 */
  async (phase: string): Promise<void> => {
    const note = { noteId: randomUUID(), title: "营业说明", revision: 1, markdown: "旧版营业时间" };
    const file = seedNote(note);
    const run = await accept({ message: "核对营业说明" });
    const job = await claim();
    await report(job, 1, started);
    await report(job, 2, { kind: "sending", sequence: 1, bodyBytes: 100, imageBytes: 0, images: [] });
    await report(job, 3, { kind: "received", sequence: 1 });
    await report(job, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    expect(await tool(job.access, "search_workspace", { query: "营业说明" })).toContain(file.id);
    const open = { id: file.id };
    expect(await tool(job.access, "open_workspace_file", open, "doc")).toContain("旧版营业时间");
    expect(JSON.parse(await tool(job.access, "cite_sources", { ids: [file.id] }, "cite"))).toEqual({ confirmed: 1, added: 1 });
    const current = seedNote({ ...note, revision: 2, markdown: "新版营业时间" });
    expect(await tool(job.access, "open_workspace_file", open, "doc")).toContain("请选择");
    expect(await tool(job.access, "open_workspace_file", open)).toContain("请选择");
    expect(await tool(job.access, "cite_sources", { ids: [file.id] })).toContain("请选择");
    expect(await tool(job.access, "cite_sources", { ids: [file.id] }, "cite")).toContain("请选择");
    expect(await tool(job.access, "open_workspace_file", { id: current.id })).toContain("新版营业时间");
    for (const method of ["b1-review-reputation", "b1-growth-pulse"]) {
      const guide = await tool(job.access, "get_analysis_method", { method });
      expect(guide).toContain("方法来源");
      expect(guide).not.toMatch(/Host|上传路径|__b1_maps__/);
    }
    await report(job, 5, phase === "续发" ? { kind: "sending", sequence: 2, bodyBytes: 200, imageBytes: 0, images: [] } : done);
    const [turn] = historyDetail(owner, shop, run.sessionId).turns;
    expect(turn).toMatchObject({ answer: "", errorCode: "source_unavailable" });
    withShopDb(
      /** 旧版进入原生上下文后，即使又读取了新版，也不得再次发送旧回执。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT count(*) n FROM b1_run_packets WHERE run=?").get(job.runId)?.n).toBe(1);
      },
    );
    expect(turn.sources).toMatchObject([{ id: file.id, stage: "cited" }, { id: current.id, stage: "read" }]);
  },
);

it("无法提取的原件显示真实限制，再次搜索不覆盖缺口或伪造实读",
  /** 通过真实 MCP 读取损坏文件和长文本，验证片段续读与回看、失败文件不可引用。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), ids = [];
    const damaged = new AdmZip();
    damaged.addFile("[Content_Types].xml", Buffer.from("<Types/>"));
    damaged.addFile("xl/workbook.xml", Buffer.from("<workbook>"));
    for (const file of [new File([new Uint8Array(damaged.toBuffer())], "损坏.xlsx"), new File(["%PDF-1.4\n损坏"], "损坏.pdf"),
      new File(["甲".repeat(3499) + "🌱第二段"], "说明.txt")]) {
      ids.push((await saveWorkspaceUpload(owner, shop, { draftId }, file, "session", randomUUID())).id);
    }
    const run = await accept({ draftId, message: "核对资料", workspaceFileIds: ids });
    const job = await claim();
    await report(job, 1, started);
    for (const id of ids.slice(0, 2)) {
      const opened = await tool(job.access, "open_workspace_file", { id });
      expect(JSON.parse(opened)).toMatchObject({ status: "unavailable", limitations: [expect.any(String)] });
      expect(await tool(job.access, "cite_sources", { ids: [id] })).toContain("只能引用");
    }
    const first = await tool(job.access, "open_workspace_file", { id: ids[2] });
    expect(JSON.parse(first)).toMatchObject({ status: "partial", data: { nextOffset: 3499 }, truncated: true });
    const rest = await tool(job.access, "open_workspace_file", { id: ids[2], offset: 3499 });
    expect(JSON.parse(rest).data.text).toBe("🌱第二段");
    await tool(job.access, "search_workspace", { query: "" });
    await report(job, 2, done);
    const [turn] = historyDetail(owner, shop, run.sessionId).turns;
    expect(turn.sources).toMatchObject([
      { stage: "searched", limitations: [expect.any(String)] }, { stage: "searched", limitations: [expect.any(String)] },
      { id: ids[2], stage: "read", truncated: true },
    ]);
  }, 15000,
);

it("拒绝新的结构化补录，已受理的旧轮次仍可执行，迟到的重放不覆盖已保存的经营资料",
  /** 门店记录与旧回执可以不同，对话里的补充数字不直接覆盖任何一项。 */
  async (): Promise<void> => {
    const ctx = { params: Promise.resolve({ id: shop }) };
    const common = { message: "核对退订", asOf: "2026-12-08T04:00:00.000Z" };
    const fill = { scope: "午市", estimated: false, saveToShop: true };
    const input = { ...common, supplement: { ...fill, metrics: [{ label: "退订", unit: "笔", previous: 3, current: 0 }] } };
    seedSupplement(shop, "week", common.asOf, { ...fill, metrics: [{ label: "退订", unit: "笔", previous: 3, current: 7 }] });
    const first = await accept(common);
    seedLegacySupplement(first.runId, input.supplement);
    const job = await claim();
    expect(JSON.parse(job.prompt).本轮补录).toMatchObject({
      填报区间: {
        上期: { 开始: "2026-11-30T00:00:00.000+08:00", 结束: "2026-12-01T12:00:00.000+08:00" },
        本期: { 开始: "2026-12-07T00:00:00.000+08:00", 结束: "2026-12-08T12:00:00.000+08:00" },
      },
      填报: [{ 期次: "上期", 数值: 3 }, { 期次: "本期", 数值: 0 }],
    });
    await report(job, 1, started);
    await report(job, 2, { kind: "failed", reason: "runtime" });
    expect(historyDetail(owner, shop, first.sessionId).turns[0].supplement).toEqual(input.supplement);
    const stream = await (await eventsGET(req("/"), params(first.runId))).text();
    expect(stream).toContain('"supplement"');
    for (const saveToShop of [true, false]) {
      const raw = { ...input, supplement: { ...input.supplement, saveToShop } };
      expect((await POST(req("/", "POST", raw), ctx)).status).toBe(422);
    }
    expect((await POST(req("/", "POST", input, first.requestId), ctx)).status).toBe(422);
    expect((await POST(req("/", "POST", { ...input, sessionId: first.sessionId, captureText: common.message }), ctx)).status).toBe(422);
    const second = await accept({ ...common, message: "今天午市退订实际是 9 笔" });
    expect(second.supplement).toBeUndefined();
    withShopDb(
      /** 拒绝的请求不会排队或修改先前已经保存的数字。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT amount FROM b1_chat_measures WHERE shop=? ORDER BY amount").all(shop))
          .toEqual([{ amount: 3 }, { amount: 7 }]);
        expect(db.prepare("SELECT count(*) n FROM b1_runs").get()?.n).toBe(2);
        expect(db.prepare("SELECT count(*) n FROM b1_sessions").get()?.n).toBe(2);
      },
    );
    await deleteHistory(owner, shop, first.sessionId);
    expect((await POST(req("/", "POST", input, first.requestId), ctx)).status).toBe(422);
    expect((await POST(req("/", "POST", common, first.requestId), ctx)).status).toBe(410);
    withShopDb(
      /** 删除后只留下拒绝重放的键，迟到的首问不得重建会话或覆写另一次更正。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT * FROM b1_deleted_supplements").all()).toEqual([{ owner, shop, request_id: first.requestId }]);
        expect(db.prepare("SELECT id FROM b1_runs").all()).toEqual([{ id: second.runId }]);
        expect(db.prepare("SELECT amount FROM b1_chat_measures WHERE shop=? AND period='current'").get(shop)?.amount).toBe(7);
      },
    );
    const next = await claim();
    expect(next.runId).toBe(second.runId);
    expect(JSON.parse(next.prompt).问题).toBe("今天午市退订实际是 9 笔");
    expect(JSON.parse(next.prompt)).not.toHaveProperty("本轮补录");
    await report(next, 1, started);
    const data = await tool(next.access, "get_business_records");
    expect(data).toContain('"数值":7');
    await report(next, 2, done);
  },
);

it("旧轮次保留待确认笔记和经营报告，未保存的旧补录不进入后续查询，同名报告按版本交付",
  /** 保留错误转述供对话质量核查，确认它不污染核算摘要、来源、导出或后续查数。 */
  async (): Promise<void> => {
    const message = "记住东门施工，再核对补录并给我一份报告。";
    const proposal = { source: "东门施工", title: "东门施工", body: "东门施工" };
    const title = "本店经营汇总";
    let sessionId: string | undefined;
    const links = [];
    for (const current of [27193, 51234]) {
      const supplement: Supplement = { scope: "门店", estimated: true, saveToShop: false, metrics: [{ metric: "revenue", current }] };
      const run: ClientRun = await accept({ sessionId, message, asOf: "2026-12-08T04:00:00.000Z" });
      seedLegacySupplement(run.runId, supplement);
      sessionId = run.sessionId;
      expect(findRun(owner, shop, "session", sessionId)?.supplement).toEqual(supplement);
      const job = await claim();
      if (links.length) expect(job.prompt).not.toMatch(/27193|99999|上次提问|上次回答/);
      await report(job, 1, started);
      const { resultId } = z.object({ resultId: z.uuid() }).parse(JSON.parse(job.prompt).本轮补录);
      const tools = await tool(job.access);
      expect(tools).toContain("propose_operating_note");
      expect(tools).toContain("generate_report");
      const pending = await tool(job.access, "propose_operating_note", proposal);
      expect(JSON.parse(pending)).toEqual({ proposalId: expect.any(String), status: "pending" });
      expect(await tool(job.access, "propose_operating_note", proposal)).toBe(pending);
      const overview: unknown = JSON.parse(await tool(job.access, "get_store_overview"));
      expect(overview).toMatchObject({ data: { 可用数据: [{ 填报区间: [] }] } });
      const receipt = await tool(job.access, "generate_report", { title, sections: [{ resultId }] });
      const { summary } = z.object({ summary: z.string() }).parse(JSON.parse(receipt));
      expect(summary).toContain(String(current));
      const wrong = "本期营业额是 99999 元。";
      await report(job, 2, { kind: "delta", text: wrong });
      const records: unknown = JSON.parse(await tool(job.access, "get_business_records"));
      expect(records).toMatchObject({ data: { 经营者填报: [] } });
      await report(job, 3, { kind: "done", text: wrong });
      const final = historyDetail(owner, shop, sessionId).turns.at(-1);
      expect(final?.noteProposals).toMatchObject([{ ...proposal, status: "pending" }]);
      expect(final?.report).toMatchObject({ title, summary, version: links.length + 1 });
      expect(final?.answer).toBe(wrong);
      expect(final?.report?.summary).not.toContain("99999");
      expect(final?.sources).toContainEqual(expect.objectContaining({ resultId, stage: "read" }));
      for (const source of final?.sources ?? []) {
        expect([source.summary, ...(source.details ?? [])].join(" ")).not.toContain("99999");
      }
      expect(final?.supplement).toEqual(supplement);
      const stream = await (await eventsGET(req("/"), params(run.runId))).text();
      expect(stream.match(/"type":"noteProposal"/g)).toHaveLength(1);
      expect(stream).toContain('"type":"done","text":"' + wrong + '"');
      expect(stream).toContain('"report":{');
      const path = "/?sessionId=" + sessionId + "&turnId=" + final?.turnId + "&format=";
      const file = await getReport(req(path + "xlsx"), { params: Promise.resolve({ id: shop }) });
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(await file.arrayBuffer());
      expect(workbook.getWorksheet("经营补录")?.getCell("D2").value).toBe(current);
      expect(workbook.getWorksheet("报告摘要")?.getCell("B2").value).toContain(String(current));
      expect(workbook.getWorksheet("报告摘要")?.getCell("B2").value).not.toContain("99999");
      links.push(path + "html");
    }
    const ctx = { params: Promise.resolve({ id: shop }) };
    const first = await (await getReport(req(links[0]), ctx)).text();
    expect(first).toContain("27193");
    expect(first).not.toMatch(/51234|99999/);
    expect(await (await getReport(req(links[1]), ctx)).text()).toContain("51234");
  },
);

it.each(["stopped", "failed", "waiting"])("报告交付后进入 %s 仍能回看和下载，摘要不补作回答",
  /** 分别验证手动停止、没有最终正文和继续追问时，刷新及断线重连沿用原报告编号。 */
  async (state: string): Promise<void> => {
    const { sessionId, runId } = await accept({ message: "给一份门店概况并分析改进方向。" });
    const job = await claim();
    await report(job, 1, started);
    const { resultId } = z.object({ resultId: z.uuid() }).parse(JSON.parse(await tool(job.access, "get_store_overview")));
    const receipt = await tool(job.access, "generate_report", { title: "门店概况", sections: [{ resultId }] });
    const { reportId, summary } = z.object({ reportId: z.uuid(), summary: z.string() }).parse(JSON.parse(receipt));
    const turnId = z.uuid().parse(findRun(owner, shop, "session", sessionId)?.turnId);
    const partial = "已核对门店资料。";
    if (state === "stopped") {
      await report(job, 2, { kind: "delta", text: partial });
      expect((await DELETE(req("/", "DELETE"), params(runId))).status).toBe(200);
      await report(job, 3, done);
    } else if (state === "failed") {
      await report(job, 2, { kind: "done", text: " " }, 422);
      await report(job, 2, { kind: "failed", reason: "runtime" });
    } else {
      seedLegacyWaiting(job.runId, ask);
    }
    expect(findRun(owner, shop, "session", sessionId)).toMatchObject({ status: state === "waiting" ? "failed" : state, turnId });
    const [turn] = historyDetail(owner, shop, sessionId).turns;
    expect(turn).toMatchObject({ turnId, report: { artifactId: reportId, summary, html: true } });
    const stream = await (await eventsGET(req("/"), params(runId))).text();
    expect(stream).toContain(reportId);
    expect(stream).not.toMatch(/"type":"(answer|done)"/);
    if (state === "waiting") {
      expect(turn.answer).toBe(ask.title);
      expect(stream).toContain('"code":"clarification_retired"');
      expect(stream).not.toContain('"type":"clarification"');
    } else {
      expect(turn.answer).toBe(state === "stopped" ? partial : "");
      expect(turn.errorCode).toBe(state === "stopped" ? "user_stopped" : "runtime");
      expect(stream).toContain('"type":"error"');
    }
    const url = "/?sessionId=" + sessionId + "&turnId=" + turnId + "&format=html";
    const file = await getReport(req(url), { params: Promise.resolve({ id: shop }) });
    expect(await file.text()).toContain("一店样本");
  },
);

it("前两版历史报告补件均恢复原件，保留原登记摘要及回答",
  /** 构造旧版建议段落和历史自动引用，补件仍须通过引用和原件哈希校验。 */
  async (): Promise<void> => {
    const { sessionId, runId } = await accept({ message: "汇总门店概况。" });
    const job = await claim();
    await report(job, 1, started);
    const { resultId } = z.object({ resultId: z.uuid() }).parse(JSON.parse(await tool(job.access, "get_store_overview")));
    const input = { title: "门店概况", sections: [{ resultId, note: "核对营业时间。" }] };
    const receipt = await tool(job.access, "generate_report", input);
    const { reportId } = z.object({ reportId: z.uuid() }).parse(JSON.parse(receipt));
    await tool(job.access, "cite_sources", { ids: [resultId] });
    await report(job, 2, done);
    const turnId = z.uuid().parse(findRun(owner, shop, "session", sessionId)?.turnId);
    const ctx = { params: Promise.resolve({ id: shop }) };
    const url = "/?sessionId=" + sessionId + "&turnId=" + turnId + "&format=html";
    const current = await (await getReport(req(url), ctx)).text();
    const archived = current.replace("助手建议：核对营业时间。", "核对营业时间。");
    expect(archived).not.toBe(current);
    for (const [recipe, expected] of [[input, archived], [{ ...input, layout: 2 }, current]] as const) {
      withShopDb(
        /** 不重建工具现场。仅保留原始配方、摘要和旧版原件的校验值。 */
        (db: DatabaseSync): void => {
          db.prepare("DELETE FROM b1_workspace_items WHERE id=?").run(reportId);
          db.prepare("UPDATE b1_run_reports SET recipe=?,summary=?,html_digest=? WHERE run=?")
            .run(JSON.stringify(recipe), "原登记摘要", createHash("sha256").update(expected).digest("hex"), runId);
        },
      );
      const response = await repair(req("/", "POST", { sessionId, turnId }), ctx);
      expect(await response.json()).toMatchObject({ report: { artifactId: reportId, summary: "原登记摘要", html: true } });
      expect(await (await getReport(req(url), ctx)).text()).toBe(expected);
    }
    expect(historyDetail(owner, shop, sessionId).turns[0].answer).toBe(done.text);
  },
);

it.each([false, true])("主模型接收方在受理和领取时复核，变更端点不允许已提交资料发往新地址，整批授权 %s",
  /** 保持域名和模型不变，只修改处理路径。旧请求键仍可查到原回执，新的派发不能复用旧确认。 */
  async (allSelected: boolean): Promise<void> => {
    vi.stubEnv("B1_RESPONSES_MODEL", "fixture-model");
    vi.stubEnv("B1_RESPONSES_URL", "https://fixture.test/first");
    const processorId = diagnosisCapabilities().processor?.id;
    const draftId = randomUUID();
    const question = { message: "分析授权的本店资料", processorId, ...(allSelected ? {
      draftId, workspaceFileIds: [await uploadPicture(draftId, "red")], imageConsent: "allSelected",
    } : {}) };
    const ctx = { params: Promise.resolve({ id: shop }) };
    expect((await POST(req("/", "POST", { ...question, processorId: undefined }), ctx)).status).toBe(422);
    const admitted = await accept(question);
    vi.stubEnv("B1_RESPONSES_URL", "https://fixture.test/second");
    expect(await accept(question, admitted.requestId)).toEqual(admitted);
    expect(claimJob()).toBeNull();
    expect(historyDetail(owner, shop, admitted.sessionId).turns[0].errorCode).toBe("processor_changed");
    expect((await POST(req("/", "POST", question), ctx)).status).toBe(409);
  },
);

it.each([undefined, "store", "selectedFiles"])("图片在 %s 范围内仅供预览，旧授权、口头请求和缓存均不能打开识别",
  /** 即使站点有其他业务的视觉配置和旧识别结果，也不能通过资料、评价或照片工具读取图片内容。 */
  async (evidenceScope: string | undefined): Promise<void> => {
    vi.stubEnv("B1_VISION_API_KEY", "other-service");
    const draftId = randomUUID();
    const file = await saveWorkspaceUpload(owner, shop, { draftId }, new File([new Uint8Array([255, 216, 255]), "仅本人可见"], "原件.jpg"), "session", randomUUID());
    const body = { draftId, message: "同意发送照片", workspaceFileIds: [file.id], evidenceScope };
    const ctx = { params: Promise.resolve({ id: shop }) };
    const photoInspection = { recipientId: "1".repeat(64), fileIds: [file.id] };
    expect((await POST(req("/", "POST", { ...body, photoInspection }), ctx)).status).toBe(422);
    withShopDb(
      /** 模拟旧版已经创建的识别缓存，验证目录和工具均不会复用。 */
      (db: DatabaseSync): void => {
        db.exec("CREATE TABLE b1_photo_versions(file TEXT PRIMARY KEY, image BLOB NOT NULL, result TEXT)");
        db.prepare("INSERT INTO b1_photo_versions VALUES(?,?,?)").run(file.id, Buffer.from("图片内容"), "历史缓存");
      },
    );
    const run = await accept(body);
    const job = await claim();
    expect(run.evidenceScope).toBe(evidenceScope ?? "store");
    expect(run.imageFileIds).toBeUndefined();
    expect(job.images).toBeUndefined();
    expect(JSON.parse(job.prompt).未附画面的图片.文件序号).toEqual([1]);
    expect(job.prompt).toContain("原件.jpg");
    expect(job.prompt).not.toMatch(/仅本人可见|历史缓存/);
    expect(await tool(job.access)).not.toContain("inspect_field_photo");
    await report(job, 1, started);
    const args = { id: file.id };
    expect(await tool(job.access, "inspect_field_photo", args)).not.toMatch(/仅本人可见|历史缓存/);
    expect(await tool(job.access, "open_workspace_file", args)).toContain("图片不通过此工具读取");
    expect(await tool(job.access, "read_review_samples", args)).not.toMatch(/仅本人可见|历史缓存/);
    expect(await tool(job.access, "cite_sources", { ids: [file.id] })).toContain("只能引用");
    await report(job, 2, done);
    const turn = historyDetail(owner, shop, run.sessionId).turns[0];
    expect(turn.progress).toContainEqual({ kind: "stage", text: expect.stringContaining("本轮附图 0/1 张") });
    expect(turn.sources).toMatchObject([
      { fileId: file.id, stage: "provided", imageStatus: "preview", summary: expect.stringContaining("仅供预览") },
    ]);
  },
);

/** 准备可真实解码的合成上传，只为当前测试的门店草稿创建图片。 */
async function uploadPicture(draftId: string, background: string, store: string = shop): Promise<string> {
  const bytes = await sharp({ create: { width: 48, height: 32, channels: 3, background } }).png().toBuffer();
  const file = new File([new Uint8Array(bytes)], background + ".png");
  return (await saveWorkspaceUpload(owner, store, { draftId }, file, "session", randomUUID())).id;
}

it("图片授权必须是本问有权读取的原件清单的有序子集，拒绝不消耗草稿",
  /** 按实际上传顺序的反序提交，核验业务清单控制顺序，越店、非图和未选版本都不能获得许可。 */
  async (): Promise<void> => {
    const draftId = randomUUID();
    const red = await uploadPicture(draftId, "red"), blue = await uploadPicture(draftId, "blue");
    const other = createShop(owner, { name: "二店", category: "hotel" }).merchant.id;
    const foreign = await uploadPicture(draftId, "green", other);
    const table = await saveWorkspaceUpload(owner, shop, { draftId }, new File(["数量\n12"], "统计.csv"), "session", randomUUID());
    const body = { draftId, message: "核对所选图片", workspaceFileIds: [blue, table.id, red], imageFileIds: [blue, red] };
    const ctx = { params: Promise.resolve({ id: shop }) };
    for (const extra of [
      { workspaceFileIds: undefined }, { workspaceFileIds: [blue] }, { imageFileIds: [red, blue] },
      { workspaceFileIds: [red], imageFileIds: undefined, attachmentsOnly: true },
      { imageFileIds: [red, red] }, { imageFileIds: [table.id] }, { imageFileIds: [] },
    ]) expect((await POST(req("/", "POST", { ...body, ...extra }), ctx)).status).toBe(422);
    const cross = { ...body, workspaceFileIds: [foreign], imageFileIds: [foreign] };
    expect((await POST(req("/", "POST", cross), ctx)).status).toBe(404);
    const run = await accept(body);
    expect(run.imageFileIds).toEqual([blue, red]);
    expect((await claim()).images).toEqual([{ id: blue, version: 1, position: 1 }, { id: red, version: 1, position: 3 }]);
  },
);

/** 从执行协议派生的内部读取请求。 */
type ImageRequest = Extract<ExecutionRequest, { op: "image" }>;
/** 代理逐包提交的出站核验事件。 */
type Sending = Extract<RunReport, { kind: "sending" }>;

/** 以独立的浏览器请求、调度领取和图像读取凭证启动一次图文任务，保留一张仅预览原件。 */
async function pictureTask(): Promise<{ run: ClientRun; job: Job; command: ImageRequest }> {
  const draftId = randomUUID(), id = await uploadPicture(draftId, "red");
  const preview = await uploadPicture(draftId, "blue");
  const run = await accept({ draftId, message: "看一下布局。", workspaceFileIds: [id, preview], imageFileIds: [id],
    evidenceScope: "selectedFiles" });
  const job = await claim();
  const { runId, attempt, ticket } = job;
  return { run, job, command: { op: "image", runId, attempt, ticket, image: { id, position: 1, version: 1 } } };
}

/** 由内部路由签发的真实图块构造代理出站回执，独立计算字节数和摘要。 */
async function imagePacket(command: ImageRequest): Promise<Sending> {
  const response = await internal(command);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const { content } = imageResponseSchema.parse(await response.json());
  if (!content) throw new Error("合成图片未能正常解码");
  const digest = createHash("sha256").update(content.url).digest("hex");
  expect(content.digest).toBe(digest);
  const imageBytes = Buffer.byteLength(content.url);
  return { kind: "sending", sequence: 1, bodyBytes: imageBytes + 100, imageBytes, images: [{ ...command.image, digest }] };
}

it.each([undefined, "selectedFiles"])("本问全部图片只覆盖所选清单内的图片，与资料范围 %s 相互独立",
  /** 对照混排清单、实际图块与回执，检查草稿中未勾选的图片和后续提问都不会继承许可。 */
  async (evidenceScope: string | undefined): Promise<void> => {
    const draftId = randomUUID(), ctx = { params: Promise.resolve({ id: shop }) };
    const red = await uploadPicture(draftId, "red"), blue = await uploadPicture(draftId, "blue");
    const omitted = await uploadPicture(draftId, "green");
    const sheet = await saveWorkspaceUpload(owner, shop, { draftId }, new File(["金额\n36"], "流水.csv"), "session", randomUUID());
    const body = { draftId, message: "看看环境和流水", evidenceScope, workspaceFileIds: [blue, sheet.id, red], imageConsent: "allSelected" };
    const run = await accept(body);
    expect(run).toMatchObject({ evidenceScope: evidenceScope ?? "store", imageFileIds: [blue, red] });
    expect(await accept(body, run.requestId)).toEqual(run);
    expect((await POST(req("/", "POST", { ...body, imageConsent: undefined }, run.requestId), ctx)).status).toBe(409);
    const { sessionId } = run, job = await claim();
    const images = [{ id: blue, version: 1, position: 1 }, { id: red, version: 1, position: 3 }];
    expect(job.images).toEqual(images);
    expect(job.prompt).not.toContain(omitted);
    expect(JSON.parse(job.prompt).选中文件).toMatchObject([{ id: blue }, { id: sheet.id }, { id: red }]);
    expect(JSON.parse(job.prompt)).not.toHaveProperty("未附画面的图片");
    const tools = await tool(job.access);
    if (evidenceScope === "selectedFiles") {
      expect(job.prompt).not.toMatch(/本店概况|一店样本|统计截止/);
      expect(tools).not.toMatch(/get_store_overview|get_business_records/);
    } else {
      expect(JSON.parse(job.prompt).本店概况).toMatchObject({ 店名: "一店样本", 经营品类: "酒店" });
      expect(tools).toContain("get_store_overview");
    }
    const { progress, sources } = historyDetail(owner, shop, sessionId).turns[0];
    const scope = evidenceScope === "selectedFiles" ? "仅用选中文件" : "同时使用门店资料";
    expect(progress).toContainEqual({ kind: "stage", text: expect.stringContaining(scope + "，附有 2 张图片") });
    expect(sources).toMatchObject([
      { fileId: blue, imageStatus: "allowed" }, { fileId: sheet.id }, { fileId: red, imageStatus: "allowed" },
    ]);
    expect(sources?.[1].imageStatus).toBeUndefined();
    const { runId, attempt, ticket } = job;
    const packet: Sending = { kind: "sending", sequence: 1, bodyBytes: 100, imageBytes: 0, images: [] };
    for (const image of images) {
      const part = await imagePacket({ op: "image", runId, attempt, ticket, image });
      packet.images.push(...part.images);
      packet.imageBytes += part.imageBytes;
      packet.bodyBytes += part.imageBytes;
    }
    await report(job, 1, started);
    await report(job, 2, packet);
    await report(job, 3, { kind: "received", sequence: 1 });
    await report(job, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    await report(job, 5, done);
    expect(historyDetail(owner, shop, sessionId).turns[0].sources).toMatchObject([
      { fileId: blue, imageStatus: "sent" }, { fileId: sheet.id }, { fileId: red, imageStatus: "sent" },
    ]);
    const next = await accept({ sessionId, message: "继续看看", workspaceFileIds: [red] });
    expect(next.evidenceScope).toBe("store");
    expect(next.imageFileIds).toBeUndefined();
    const retry = await claim();
    expect(retry.images).toBeUndefined();
    expect(retry.prompt).not.toMatch(/上次提问|上次回答/);
    expect(historyDetail(owner, shop, sessionId).turns[1].sources).toMatchObject([{ fileId: red, imageStatus: "preview" }]);
    await report(retry, 1, started);
    await report(retry, 2, done);
  },
);

it("整批授权拒绝空清单、非图清单、跨店和混用许可，旧会话也不能隐式授权历史图片",
  /** 拒绝后仍可提交同一草稿。即使旧追问继承文件目录，授权也必须重新指定清单。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), ctx = { params: Promise.resolve({ id: shop }) };
    const id = await uploadPicture(draftId, "blue");
    const other = createShop(owner, { name: "其他门店", category: "hotel" }).merchant.id;
    const foreign = await uploadPicture(draftId, "red", other);
    const text = await saveWorkspaceUpload(owner, shop, { draftId }, new File(["文字"], "资料.txt"), "session", randomUUID());
    const request = { draftId, message: "本问分析图片", imageConsent: "allSelected", workspaceFileIds: [id] };
    for (const extra of [
      { workspaceFileIds: undefined }, { workspaceFileIds: [] }, { workspaceFileIds: [text.id] }, { workspaceFileIds: [id, id] },
      { imageFileIds: [id] }, { imageConsent: true }, { imageConsent: "all" },
    ]) expect((await POST(req("/", "POST", { ...request, ...extra }), ctx)).status).toBe(422);
    expect((await POST(req("/", "POST", { ...request, workspaceFileIds: [id, foreign] }), ctx)).status).toBe(404);
    const { run, pending } = await waiting({ ...request, attachmentsOnly: true, evidenceScope: "selectedFiles" });
    const reply = { sessionId: run.sessionId, clarificationId: pending.id, message: "继续", imageConsent: "allSelected" };
    expect((await POST(req("/", "POST", reply), ctx)).status).toBe(422);
    const next = await accept({ ...reply, workspaceFileIds: [id] });
    expect(next).toMatchObject({ evidenceScope: "selectedFiles", imageFileIds: [id] });
    expect((await claim()).images).toEqual([{ id, position: 1, version: 1 }]);
  },
);

it("领取前校正方向并移除元数据，拒绝伪装格式、动画及超长边，不改变原件",
  /** 在同一轮中核验经过解码的实际图块及逐项失败记录，原件仍由资料库独立保存。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), workspaceFileIds: string[] = [];
    const jpeg = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: "red" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const wide = await sharp({ create: { width: 17000, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
    // 两帧 4×4 合成动画，默认 PNG 解码仅能取得首帧。
    const animated = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAYSKo+YAAAAaZmNUTAAAAAAAAAAEAAAABAAAAAAAAAAAAAEAAQAAWyfsAAAAACJJREFUeJxjYGBg+A/G/0EUiAVk/IcIInGARD2I8b+B4T8AyHYT7S92iioAAAAaZmNUTAAAAAEAAAAEAAAAAQAAAAAAAAADAAEAAQAAwjuiwgAAABhmZEFUAAAAAnicY/j/n4HhfwMQ/2eoBwAp5gX7e/XDPQAAAABJRU5ErkJggg==", "base64");
    const frames = [];
    for (const background of ["blue", "green"]) {
      frames.push(await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer());
    }
    const webp = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
    const disguised = new File([new Uint8Array(jpeg)], "伪装.png");
    await expect(saveWorkspaceUpload(owner, shop, { draftId }, disguised, "session", randomUUID())).rejects.toMatchObject({ status: 422 });
    for (const [name, bytes] of Object.entries({ "现场.jpg": jpeg, "动画.png": animated, "过宽.png": wide, "多帧.webp": webp })) {
      const file = new File([new Uint8Array(bytes)], name);
      workspaceFileIds.push((await saveWorkspaceUpload(owner, shop, { draftId }, file, "session", randomUUID())).id);
    }
    const run = await accept({ message: "看图", draftId, workspaceFileIds, imageFileIds: workspaceFileIds });
    const { runId, attempt, ticket, images } = await claim();
    expect(images).toHaveLength(workspaceFileIds.length);
    for (const image of images ?? []) {
      const response = await internal({ op: "image", runId, attempt, ticket, image });
      const { content } = imageResponseSchema.parse(await response.json());
      if (image.position !== 1) {
        expect(content).toBeUndefined();
        continue;
      }
      if (!content) throw new Error("未收到正确方向的静态图片");
      const info = await sharp(Buffer.from(content.url.split(",")[1], "base64")).metadata();
      expect(info).toMatchObject({ width: 800, height: 1600, format: "jpeg" });
      expect(info.exif).toBeUndefined();
      expect(info.icc).toBeUndefined();
    }
    const [original] = getWorkspaceAttachments(owner, shop, { sessionId: run.sessionId }, [workspaceFileIds[0]]);
    expect(original.bytes.equals(jpeg)).toBe(true);
  },
);

it("图片读取拒绝浏览器、错误服务凭证、越权版本和已过期租约，新代次须重新领取",
  /** 错误读取与有效读取均走真实路由，旧代次已经处理的图块不能直接作为新代次发包凭据。 */
  async (): Promise<void> => {
    const { run, job, command } = await pictureTask();
    expect((await internal(command, token, { Origin: base })).status).toBe(403);
    expect((await internal(command, token, { Cookie: "browser=1" })).status).toBe(403);
    expect((await internal(command, job.access)).status).toBe(403);
    const { image } = command;
    const preview = z.uuid().parse(run.workspaceFileIds?.[1]);
    for (const extra of [
      { ticket: job.access.slice(4) }, { attempt: job.attempt + 1 }, { image: { ...image, version: 2 } },
      { image: { ...image, position: 2 } }, { image: { ...image, id: preview, position: 2 } },
    ]) expect((await internal({ ...command, ...extra })).status).toBe(403);
    const packet = await imagePacket(command);
    lose(job);
    expect((await internal(command)).status).toBe(403);
    const retry = await claim();
    expect(retry.attempt).toBe(job.attempt + 1);
    expect((await internal(command)).status).toBe(403);
    await report(retry, 1, started);
    await report(retry, 2, packet, 409);
    await report(retry, 2, { kind: "failed", reason: "runtime" });
    expect(historyDetail(owner, shop, run.sessionId).turns[0].sources?.[0]).toMatchObject({ imageStatus: "allowed" });
  },
);

it("只有已获准图块的有效送达回执才允许引用，续包仍须逐次复核",
  /** 验证伪造回执、错序、错误摘要和不完整续包均不能改变可见来源或发布答案。 */
  async (): Promise<void> => {
    const { run, job, command } = await pictureTask();
    const packet = await imagePacket(command), ref = packet.images[0];
    const citation = { ids: [ref.id] };
    await report(job, 1, started);
    expect((await internal(command)).status).toBe(403);
    expect(await tool(job.access, "cite_sources", citation)).toContain("送达确认");
    await report(job, 2, { kind: "received", sequence: 1 }, 409);
    for (const extra of [
      { sequence: 2 }, { imageBytes: 1 }, { images: [] }, { images: [{ ...ref, version: 2 }] },
      { images: [{ ...ref, digest: "0".repeat(64) }] },
    ]) await report(job, 2, { ...packet, ...extra }, 409);
    await report(job, 2, packet);
    await report(job, 3, { kind: "received", sequence: 2 }, 409);
    expect(await tool(job.access, "cite_sources", citation)).toContain("送达确认");
    expect(historyDetail(owner, shop, run.sessionId).turns[0].sources?.[0]).toMatchObject({ imageStatus: "unknown", stage: "provided" });
    await report(job, 3, { kind: "received", sequence: 1 });
    await report(job, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    expect(JSON.parse(await tool(job.access, "cite_sources", citation))).toEqual({ confirmed: 1, added: 1 });
    await report(job, 5, { ...packet, sequence: 2, images: [], imageBytes: 0 }, 409);
    await report(job, 5, { ...packet, sequence: 2 });
    await report(job, 6, done);
    const [turn] = historyDetail(owner, shop, run.sessionId).turns;
    expect(turn).toMatchObject({ answer: "", errorCode: "image_unavailable", sources: [
      { id: ref.id, stage: "cited", imageStatus: "sent" }, { stage: "provided", imageStatus: "preview" },
    ] });
    const replay = await (await eventsGET(req("/"), params(run.runId))).text();
    expect(replay).not.toMatch(/data:image|"type":"done"/);
    expect(replay).not.toContain(ref.digest);
  },
);

it.each([
  ["读取", "图片换版"], ["读取", "接收方变更"],
  ["续包", "图片换版"], ["续包", "接收方变更"], ["续包", "租约过期"],
  ["终答", "图片换版"], ["终答", "接收方变更"], ["终答", "租约过期"],
])("%s 前发现%s，旧许可不能再签发图块、放行出站或发布正文",
  /** 领取之后让许可失效，已经送达的初包也不能授权下一包或迟到的回复。 */
  async (phase: string, change: string): Promise<void> => {
    const { run, job, command } = await pictureTask();
    const { runId, attempt, ticket } = command;
    const packet = await imagePacket(command);
    if (phase !== "读取") {
      await report(job, 1, started);
      await report(job, 2, packet);
      await report(job, 3, { kind: "received", sequence: 1 });
      await report(job, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    }
    const replaced = change === "图片换版", expired = change === "租约过期";
    if (expired) lose(job);
    else if (replaced) {
      withShopDb(
        /** 在相同文件编号下模拟版本变化，旧文件名和图片字节不足以继续使用原许可。 */
        (db: DatabaseSync): void => {
          expect(db.prepare("UPDATE b1_workspace_items SET version=version+1 WHERE id=?").run(command.image.id).changes).toBe(1);
        },
      );
    } else vi.stubEnv("B1_RESPONSES_URL", "https://fixture.test/changed");
    if (phase === "读取") {
      expect((await internal(command)).status).toBe(replaced ? 410 : 409);
      expect(await (await internal({ op: "renew", runId, attempt, ticket })).json()).toEqual({ state: "closed" });
    } else {
      const event = phase === "续包" ? { ...packet, sequence: 2 } : done;
      const result = await internal({ op: "report", runId, attempt, ticket, eventKey: 5, event });
      if (expired) expect(result.status).toBe(403);
      else expect(await result.json()).toEqual({ state: "closed" });
    }
    expect(findRun(owner, shop, "session", run.sessionId)?.status).toBe("failed");
    expect(historyDetail(owner, shop, run.sessionId).turns[0]).toMatchObject({
      answer: "", errorCode: expired ? "lease_lost" : replaced ? "image_unavailable" : "processor_changed",
    });
    expect(await tool(job.access)).toBe("已撤权");
  },
);

it.each(["跳过", "继续答复"])("%s 可以保留原件目录，不能沿用上一问的发送许可、图像引用或题干",
  /** 首问真实投递、引用并提出追问。续问仅保留经营者主动选择的信息，旧图片恢复为预览。 */
  async (mode: string): Promise<void> => {
    const { run, job, command } = await pictureTask();
    const { sessionId, workspaceFileIds } = run;
    const packet = await imagePacket(command);
    await report(job, 1, started);
    await report(job, 2, packet);
    await report(job, 3, { kind: "received", sequence: 1 });
    await report(job, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    const citation = { ids: [command.image.id] };
    expect(JSON.parse(await tool(job.access, "cite_sources", citation))).toEqual({ confirmed: 1, added: 1 });
    seedLegacyWaiting(job.runId, ask);
    const question = clarificationSchema.parse(historyDetail(owner, shop, sessionId).turns[0].clarification);
    expect(findRun(owner, shop, "session", sessionId)?.imageFileIds).toBeUndefined();
    const answer = mode === "跳过" ? { skip: true } : {
      workspaceFileIds, responses: [{ questionId: question.questionIds[0], text: "午市", choiceIds: [] }],
    };
    const next = await accept({ sessionId, clarificationId: question.id, message: mode, ...answer });
    expect(next.workspaceFileIds).toEqual(workspaceFileIds);
    expect(next.imageFileIds).toBeUndefined();
    const retry = await claim();
    expect(retry.images).toBeUndefined();
    expect(retry.prompt).not.toContain(ask.questions[0].question);
    const { runId, attempt, ticket } = retry;
    expect((await internal({ ...command, runId, attempt, ticket })).status).toBe(403);
    await report(retry, 1, started);
    expect(await tool(retry.access, "cite_sources", citation)).toContain("只能引用");
    await report(retry, 2, done);
    expect(historyDetail(owner, shop, sessionId).turns[1].sources?.[0]).toMatchObject({
      id: command.image.id, imageStatus: "preview", stage: "provided",
    });
  },
);

it("最终清单决定续答文件顺序、容量和删除，拒绝后的草稿和原追问仍能继续",
  /** 先补件至八份，再移除一项并重新确认目标。检查实际派发内容和 MCP 访问权。 */
  async (): Promise<void> => {
    const draft = randomUUID();
    const first = await saveWorkspaceUpload(owner, shop, { draftId: draft },
      new File(["原文件"], "1.txt"), "session", randomUUID());
    const { run, pending } = await waiting({ message: "按顺序核对文件", draftId: draft, workspaceFileIds: [first.id],
      evidenceScope: "selectedFiles" });
    const { sessionId } = run, draftId = randomUUID();
    const files = [first.id];
    for (let i = 2; i <= 9; i++) {
      const item = await saveWorkspaceUpload(owner, shop, { sessionId, draftId },
        new File(["内容" + i], i + ".txt"), "session", randomUUID());
      files.push(item.id);
    }
    const input = { sessionId, draftId, clarificationId: pending.id, evidenceScope: "selectedFiles", message: "补充附件" };
    const ctx = { params: Promise.resolve({ id: shop }) };
    for (const workspaceFileIds of [files, [first.id, first.id], files.slice(1, 4)]) {
      expect((await POST(req("/", "POST", { ...input, workspaceFileIds }), ctx)).status).toBe(422);
    }
    const selected = files.slice(0, 8);
    const accepted = await accept({ ...input, workspaceFileIds: selected });
    expect(accepted.original).toBe("按顺序核对文件");
    expect(accepted.workspaceFileIds).toEqual(selected);
    expect(
      /** 受理后会话不能取回未选中的第九份暂存件。 */
      (): void => { getWorkspaceItem(owner, shop, { sessionId }, files[8]); },
    ).toThrow("找不到这份资料");
    const job = await claim();
    expect(JSON.parse(job.prompt).选中文件).toMatchObject(selected.map(
      /** 每个显示位置都应对应同一份不可变原件。 */
      (id: string): { id: string } => ({ id }),
    ));
    await report(job, 1, started);
    seedLegacyWaiting(job.runId, ask);
    const next = clarificationSchema.parse(historyDetail(owner, shop, sessionId).turns.at(-1)?.clarification);
    const reply = { sessionId, message: "只看第二份", confirmedGoal: "只看第二份", clarificationId: next.id,
      workspaceFileIds: [files[1]], evidenceScope: "selectedFiles" };
    const limited = await accept(reply);
    expect(limited.original).toBe(reply.confirmedGoal);
    const last = await claim();
    expect(last.prompt).not.toMatch(/1\.txt|按顺序核对文件|54321/);
    expect(last.prompt).toContain("2.txt");
    await report(last, 1, started);
    expect(await tool(last.access, "open_workspace_file", { id: first.id })).toContain("请选择本轮授权");
    await report(last, 2, done);
  },
);

it.each(["跳过", "续答", "重新选择"])("临时入口和仅本轮补录在%s时不从追问题干或历史回执继承",
  /** 重新标注只授权该位置，普通下一问也不继承临时资料。 */
  async (action: string): Promise<void> => {
    const location = { label: "临时南入口", latitude: 30.45678, longitude: 120.12345 };
    const supplement: Supplement = { scope: "本店", estimated: false, saveToShop: false, metrics: [{ metric: "revenue", current: 27193 }] };
    const { run, pending } = await waiting({ message: "比较本周经营状况", location }, supplement);
    const reply = { sessionId: run.sessionId, clarificationId: pending.id, message: "继续分析",
      ...(action === "跳过" ? { skip: true } : { responses: [{ questionId: pending.questionIds[0], text: "午市", choiceIds: [] }] }),
      ...(action === "重新选择" ? { location } : {}) };
    const accepted = await accept(reply);
    expect(await accept(reply, accepted.requestId)).toEqual(accepted);
    const job = await claim();
    expect(job.prompt).not.toMatch(/54321|27193/);
    if (action === "重新选择") {
      expect(JSON.parse(job.prompt).经营者标注).toEqual(location);
    } else expect(job.prompt).not.toMatch(/27193|临时南入口|30\.45678/);
    await report(job, 1, started);
    await report(job, 2, done);
    await accept({ sessionId: run.sessionId, message: "核对周末" });
    const next = await claim();
    expect(next.prompt).not.toMatch(/27193|临时南入口|30\.45678/);
    await report(next, 1, started);
    expect(await tool(next.access, "get_business_records")).not.toContain("27193");
    await report(next, 2, done);
  },
);

it("隔离计算的每次取件和输出都受本轮授权、调用标识与文件版本约束",
  /** 通过实际内部接口核对身份、授权范围、顺序、重放和中途撤权。 */
  async (): Promise<void> => {
    const note = { noteId: randomUUID(), title: "批次", revision: 1, markdown: "首批 18 件" };
    const file = seedNote(note);
    await accept({ message: "分析批次" });
    const job = await claim();
    await report(job, 1, started);
    const command = { callId: randomUUID(), fileIds: [file.id], bytes: 120, digest: "a".repeat(64) };
    /** 调用使用与 Worker 一致的双重凭据。 */
    function invoke(action: object, patch: object = {}, key = token): Promise<Response> {
      return analysis(new Request(base + "/api/internal/b1/analysis", {
        method: "POST", headers: { Authorization: "Bearer " + key, [storeToolHeader]: job.access },
        body: JSON.stringify({ ...command, ...patch, action }),
      }));
    }
    const start = { op: "start" }, read = { op: "read", index: 0 };
    expect((await invoke(start, {}, "invalid")).status).toBe(403);
    expect((await invoke(read)).status).toBe(409);
    expect((await invoke(start)).status).toBe(204);
    expect((await invoke(start)).status).toBe(409);
    expect((await invoke(read, { fileIds: [randomUUID()] })).status).toBe(409);
    expect((await invoke({ ...read, asPdf: true })).status).toBe(415);
    expect(await (await invoke(read)).text()).toBe(note.markdown);
    const finish = { op: "finish", result: { ok: true, output: "18" } };
    expect((await invoke(finish)).status).toBe(200);
    expect((await invoke(finish)).status).toBe(409);
    const sending = { kind: "sending", images: [], imageBytes: 100, sequence: 1, bodyBytes: 200 } as const;
    await report(job, 2, { ...sending, images: [], views: [{ callId: randomUUID(), bytes: 100 }] }, 409);
    const callId = randomUUID();
    await report(job, 2, { kind: "activity", operation: "view_image", callId });
    await report(job, 3, { ...sending, images: [], views: [{ callId, bytes: 100 }] });
    command.callId = randomUUID();
    expect((await invoke(start)).status).toBe(204);
    seedNote({ ...note, revision: 2, markdown: "新版" });
    expect((await invoke(finish)).status).toBe(403);
    expect((await invoke(read)).status).toBe(403);
  },
);

it("按需生成的 PDF 只交给仍持有原件权限的计算，转换中止后不交付迟到的副本",
  /** 仅替换耗时的转换器。真实上传和授权请求验证序号、原件不变及转换期间可以停止会话。 */
  async (): Promise<void> => {
    const draftId = randomUUID();
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("零售库存").addRows([["编号", "库存"], ["001", 12]]);
    const source = Buffer.from(await workbook.xlsx.writeBuffer());
    const item = await saveWorkspaceUpload(owner, shop, { draftId },
      new File([new Uint8Array(source)], "库存.xlsx"), "session", randomUUID());
    const run = await accept({ message: "核对库存报表的版面", draftId, workspaceFileIds: [item.id] });
    const job = await claim();
    await report(job, 1, started);
    const command = { callId: randomUUID(), fileIds: [item.id], bytes: 120, digest: "c".repeat(64) };
    /** 只使用内部凭证和本轮单次计算编号，文件索引以绑定顺序为准。 */
    function invoke(action: object): Promise<Response> {
      return analysis(new Request(base + "/api/internal/b1/analysis", {
        method: "POST", headers: { Authorization: "Bearer " + token, [storeToolHeader]: job.access },
        body: JSON.stringify({ ...command, action }),
      }));
    }
    const convert = vi.spyOn(conversion, "convertDocument");
    const read = { op: "read", index: 0 }, render = { ...read, asPdf: true };
    expect((await invoke(render)).status).toBe(409);
    expect((await invoke({ op: "start" })).status).toBe(204);
    expect((await invoke({ ...render, index: 1 })).status).toBe(403);
    expect((await invoke({ ...render, path: "/tmp/file" })).status).toBe(422);
    expect(convert).not.toHaveBeenCalled();
    const copy = Buffer.from("%PDF-1.7\n示例");
    convert.mockResolvedValueOnce(copy);
    const rendered = await invoke(render);
    expect(convert).toHaveBeenCalledWith({ asPdf: ".xlsx" }, source, expect.any(AbortSignal));
    expect(rendered.headers.get("X-File-Extension")).toBe(".pdf");
    expect(rendered.headers.get("Cache-Control")).toBe("private, no-store");
    expect(Buffer.from(await rendered.arrayBuffer()).equals(copy)).toBe(true);
    const original = await invoke(read);
    expect(original.headers.get("X-File-Extension")).toBe(".xlsx");
    expect(Buffer.from(await original.arrayBuffer()).equals(source)).toBe(true);
    const startedConversion = Promise.withResolvers<void>(), finished = Promise.withResolvers<Buffer>();
    convert.mockImplementationOnce(
      /** 等待真实停止请求完成后再允许转换返回。 */
      (): Promise<Buffer> => { startedConversion.resolve(); return finished.promise; },
    );
    const delayed = invoke(render);
    await startedConversion.promise;
    expect((await DELETE(req("/", "DELETE"), params(run.runId))).status).toBe(200);
    finished.resolve(copy);
    expect((await delayed).status).toBe(403);
    expect((await invoke(render)).status).toBe(403);
    expect(convert).toHaveBeenCalledTimes(2);
  },
);

it("分析成果按版本归档，导出工作表可复读且依赖撤销后不可下载",
  /** 真实生成图表和工作簿，检验下载内容与会话边界。 */
  async (): Promise<void> => {
    const note = { noteId: randomUUID(), title: "入库", revision: 1, markdown: "两批" };
    const file = seedNote(note);
    const run = await accept({ message: "做一张趋势图，导出工作表" });
    const job = await claim();
    await report(job, 1, started);
    const command = { callId: randomUUID(), fileIds: [file.id], bytes: 120, digest: "b".repeat(64) };
    /** 走同一工作台 API，二进制请求的元数据与原件授权解析分开。 */
    function invoke(action: object, bytes?: Buffer): Promise<Response> {
      const metadata = JSON.stringify({ ...command, action });
      return analysis(new Request(base + "/api/internal/b1/analysis", {
        method: "POST", headers: { Authorization: "Bearer " + token, [storeToolHeader]: job.access,
          ...bytes ? { [productHeader]: Buffer.from(metadata).toString("base64url") } : {} },
        body: bytes ? new Uint8Array(bytes) : metadata,
      }));
    }
    const ids: string[] = [];
    expect((await invoke({ op: "start" })).status).toBe(204);
    expect((await invoke({ op: "read", index: 0 })).status).toBe(200);
    expect((await invoke({ op: "finish", result: { ok: true, output: "已装载" } })).status).toBe(200);
    command.fileIds = [];
    for (const version of [1, 2]) {
      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet("明细").addRows([["批次", "数量"], ["=1+1", 2], ["第二次", 12 + version]]);
      for (const [title, content] of [
        ["入库.png", await sharp({ create: { width: 80 + version, height: 70, channels: 3, background: "blue" } }).png().toBuffer()],
        ["入库.xlsx", Buffer.from(await workbook.xlsx.writeBuffer())],
      ] as const) {
        command.callId = randomUUID();
        const action = { op: "deliver", title };
        expect((await invoke(action, Buffer.from("invalid"))).status).toBe(422);
        expect((await invoke(action, content)).status).toBe(409);
        command.callId = randomUUID();
        const response = await invoke(action, content);
        expect(response.status).toBe(200);
        const data = (await response.json()).data;
        expect(data.artifacts).toMatchObject([{ title, version }]);
        ids.push(data.artifacts[0].id);
        expect((await (await invoke(action, content)).json()).data).toEqual(data);
        expect((await invoke({ ...action, title: "替换.txt" }, content)).status).toBe(409);
        expect((await invoke(action, Buffer.from("替换内容"))).status).toBe(409);
      }
    }
    const context = { sessionId: run.sessionId };
    expect(() => getWorkspaceItem(owner, shop, context, ids[0])).toThrow();
    await report(job, 2, done);
    const records = getWorkspaceAttachments(owner, shop, context, ids);
    expect((await sharp(records[0].bytes).metadata()).format).toBe("png");
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(new Uint8Array(records[3].bytes).buffer);
    expect(book.worksheets[0].getCell("A2").value).toBe("=1+1");
    expect(book.worksheets[0].getCell("B3").value).toBe(14);
    expect(() => getWorkspaceItem(owner, shop, {}, ids[0])).toThrow();
    seedNote({ ...note, revision: 2, markdown: "已修订" });
    expect(() => getWorkspaceAttachments(owner, shop, context, ids)).toThrow();
  },
);

it.each(["stopped", "failed"])("分析文件登记后进入 %s，回收未交付的版本并保留其他资料引用的内容",
  /** 使用同一会话重新生成同名文件，验证失败不会占用版本号或丢失已有原件。 */
  async (state: string): Promise<void> => {
    const note = seedNote({ noteId: randomUUID(), title: "库存", revision: 1, markdown: "库存十件" });
    const { sessionId, runId } = await accept({ message: "导出库存" });
    const job = await claim();
    await report(job, 1, started);
    expect(await tool(job.access, "open_workspace_file", { id: note.id })).toContain("库存十件");
    const product = { title: "库存.txt", mime: "text/plain", bytes: Buffer.from("盘点完成") };
    withShopDb(
      /** 登记一份新内容和一份与现有笔记共用字节的成果。 */
      (db: DatabaseSync): void => {
        storeExports(db, readRun(db, runId), [product, { ...product, title: "备份.txt", bytes: Buffer.from("库存十件") }]);
      },
    );
    if (state === "stopped") {
      expect((await DELETE(req("/", "DELETE"), params(runId))).status).toBe(200);
      await report(job, 2, done);
    } else await report(job, 2, { kind: "failed", reason: "runtime" });
    const [turn] = historyDetail(owner, shop, sessionId).turns;
    expect(turn.sources).toMatchObject([{ fileId: note.id }]);
    expect(getWorkspaceAttachments(owner, shop, {}, [note.id])[0].bytes.toString()).toBe("库存十件");
    const next = await accept({ sessionId, message: "再导出一次" });
    const retry = await claim();
    await report(retry, 1, started);
    withShopDb(
      /** 独有字节和来源关联随未交付成果一同释放。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT 1 FROM b1_workspace_blobs WHERE bytes=?").get(product.bytes)).toBeUndefined();
        expect(db.prepare("SELECT 1 FROM b1_analysis_sources").get()).toBeUndefined();
        expect(storeExports(db, readRun(db, next.runId), [product])).toMatchObject([{ version: 1 }]);
      },
    );
    await report(retry, 2, done);
    expect(historyDetail(owner, shop, sessionId).turns[1].sources).toMatchObject([{ generated: true, version: 1 }]);
  },
);

it("升级前在途任务可先续租再读取原件，无须先打开资料空间",
  /** 从已读笔记的在途状态模拟旧库，第一条内部请求直接检查上下文版本。 */
  async (): Promise<void> => {
    const file = seedNote({ noteId: randomUUID(), title: "入库", revision: 1, markdown: "首批 7 件" });
    await accept({ message: "查看入库批次" });
    const job = await claim();
    await report(job, 1, started);
    expect(await tool(job.access, "open_workspace_file", { id: file.id })).toContain("首批");
    withShopDb(
      /** 还原既有会话、原件和运行记录都已存在但尚未生成任何成果的旧版结构。 */
      (db: DatabaseSync): void => { db.exec("DROP TABLE b1_analysis_sources"); },
    );
    const { runId, attempt, ticket } = job;
    const renewed = await internal({ op: "renew", runId, attempt, ticket });
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toEqual({ state: "running" });
    await report(job, 2, done);
  },
);

it.each(["正常续问", "资料换版", "停止排队", "派发后失租"])("连续排队超时后%s，按原生状态与现有授权决定是否续聊",
  /** 连续两次未领取的失败保留已提交目录。超时请求仍可回看，不能擅自重放给模型。 */
  async (scenario: string): Promise<void> => {
    const root = join(dir, "b1-threads");
    const note = { noteId: randomUUID(), title: "销售记录", revision: 1, markdown: "零售收入 100 元" };
    const file = seedNote(note);
    const { sessionId } = await accept({ message: "核对销售记录" });
    const first = await claim();
    if (!first.native) throw new Error("未签发原生状态键");
    mkdirSync(join(root, first.native.key), { recursive: true });
    await report(first, 1, started);
    expect(await tool(first.access, "open_workspace_file", { id: file.id })).toContain("零售收入");
    await report(first, 2, done);

    for (const message of ["增加毛利率", "改为税后口径"]) {
      const pending = await accept({ sessionId, message });
      withShopDb(
        /** 只令待领取的请求到期，保留调度、收尾和清理过程。 */
        (db: DatabaseSync): void => { db.prepare("UPDATE b1_runs SET deadline_ms=1 WHERE id=?").run(pending.runId); },
      );
      expect(claimJob()).toBeNull();
      expect(historyDetail(owner, shop, sessionId).turns.at(-1)).toMatchObject({ question: message, errorCode: "queue_timeout" });
      expect((await accept({ sessionId, message }, pending.requestId)).status).toBe("failed");
      await cleanupSnapshots();
      expect(readdirSync(root)).toEqual([first.native.key]);
    }

    if (scenario === "资料换版") seedNote({ ...note, revision: 2, markdown: "零售收入 110 元" });
    if (scenario === "停止排队") {
      const pending = await accept({ sessionId, message: "停止本次修改" });
      expect((await DELETE(req("/", "DELETE"), params(pending.runId))).status).toBe(200);
    }
    if (scenario === "派发后失租") {
      await accept({ sessionId, message: "再做一次" });
      const lost = await claim();
      await report(lost, 1, started);
      lose(lost);
      expect(claimJob()).toBeNull();
    }
    await accept({ sessionId, message: "继续" });
    const next = await claim();
    expect(next.prompt).not.toMatch(/毛利率|税后口径/);
    if (scenario === "正常续问") expect(next.native?.resume).toEqual({ threadId: started.thread, key: first.native.key });
    else expect(next.native?.resume).toBeUndefined();
  },
);

it("同店的新会话没有原会话记忆，孤立、已替换和已删除的状态目录由轮询回收",
  /** 不读取任何 Codex 内部文件。用真实会话授权和目录键验证切换、停止复用和物理清理的顺序。 */
  async (): Promise<void> => {
    const root = join(dir, "b1-threads");
    const first = await accept({ message: "这次方案暂定名为清风" });
    const original = await claim();
    if (!original.native) throw new Error("未签发原生状态键");
    mkdirSync(join(root, original.native.key), { recursive: true });
    mkdirSync(join(root, randomUUID()));
    await cleanupSnapshots();
    expect(readdirSync(root)).toEqual([original.native.key]);
    await report(original, 1, started);
    await report(original, 2, done);
    const other = await accept({ message: "我刚才说了什么？" });
    const isolated = await claim();
    expect(isolated.native?.resume).toBeUndefined();
    expect(isolated.prompt).not.toContain("清风");
    await report(isolated, 1, { ...started, thread: "other" });
    await report(isolated, 2, done);
    await deleteHistory(owner, shop, other.sessionId);
    await accept({ sessionId: first.sessionId, message: "改一下方案" });
    const next = await claim();
    if (!next.native) throw new Error("未签发原生状态键");
    expect(next.native.resume).toEqual({ threadId: started.thread, key: original.native.key });
    mkdirSync(join(root, next.native.key));
    await cleanupSnapshots();
    expect(readdirSync(root)).toHaveLength(2);
    await report(next, 1, { ...started, turn: "next" });
    await report(next, 2, done);
    await cleanupSnapshots();
    expect(readdirSync(root)).toEqual([next.native.key]);
    await deleteHistory(owner, shop, first.sessionId);
    await cleanupSnapshots();
    expect(readdirSync(root)).toEqual([]);
  },
);

it("直接附图可在当前会话续聊，历史图块逐包验摘要，旧授权只在临时副本使用",
  /** 从真实草稿到派发、图片处理与连续三轮投递，核验错误图块不能冒充上一轮原件。 */
  async (): Promise<void> => {
    const draftId = randomUUID(), id = await uploadPicture(draftId, "green");
    const { sessionId } = await accept({ draftId, message: "核对颜色", workspaceFileIds: [id], imageFileIds: [id], imageScope: "session" });
    const first = await claim();
    const { runId, attempt, ticket } = first;
    const packet = await imagePacket({ op: "image", runId, attempt, ticket, image: { id, version: 1, position: 1 } });
    await report(first, 1, started);
    await report(first, 2, packet);
    await report(first, 3, { kind: "received", sequence: 1 });
    await report(first, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    await report(first, 5, done);
    await accept({ sessionId, message: "再说一次" });
    const next = await claim();
    expect(next.native?.resume?.key).toBe(first.native?.key);
    expect(next.images).toBeUndefined();
    const ref = { digest: packet.images[0].digest, bytes: packet.imageBytes };
    await report(next, 1, started);
    await report(next, 2, { ...packet, images: [], priorImages: [{ ...ref, digest: "0".repeat(64) }] }, 409);
    await report(next, 2, { ...packet, images: [], priorImages: [ref] });
    await report(next, 3, { kind: "received", sequence: 1 });
    await report(next, 4, { kind: "settled", sequence: 1, responseBytes: 100 });
    await report(next, 5, done);
    await accept({ sessionId, message: "单次附图", workspaceFileIds: [id], imageFileIds: [id] });
    const last = await claim();
    expect(last.native).toMatchObject({ temporary: true, resume: { key: next.native?.key } });
  },
);
