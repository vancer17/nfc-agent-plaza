// @vitest-environment node
/** B1 会话标题与推荐从真实业务库、受理和执行接口往返。测试模型只提交受约束的成品。 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as execute } from "@/app/api/internal/b1/execution/route";
import { POST as groupPost } from "@/app/api/merchant/diagnosis/chat/starters/route";
import { GET as readDirectory } from "@/app/api/merchant/shops/[id]/diagnosis/chat/history/route";
import { POST as shopPost } from "@/app/api/merchant/shops/[id]/diagnosis/chat/starters/route";
import { starterResponseSchema, type StarterResponse } from "@/domain/b1/chat-copy";
import { copyJobSchema, type CopyJob, type CopyResult, type RunReport } from "@/domain/b1/execution";
import { createShop, withShopDb } from "@/server/shops/store";
import { fixtureProcessorId } from "@/test/b1-processor";
import { fieldOwner, fieldShop, fieldUpload, startField, type FieldJob } from "@/test/run-field";
import { controlRun } from "./chat-execution";
import { groupScopeKey } from "./group-snapshot";
import { deleteHistory, historyDetail, listHistory, manageHistory } from "./history";
import { copyWindowMs } from "./history-store";
import { runLimits } from "./run-resources";
import { beijingOffsetMs } from "@/domain/b1/evidence";

vi.mock("@/server/merchant-context",
  /** 替换登录入口，权限和范围仍走生产查询。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

const token = randomBytes(32).toString("hex"), origin = "https://example.test";
const questions = ["本周新办了几张会员卡？","反馈都集中在哪些时段？","哪里最值得投放活动？"];
const title = "午市客单价比较";
const message = "我们店这星期中午平均每单花了多少钱，和之前比有什么变化吗？";
let shop: string, processorId: string, close: () => void;

beforeEach(
  /** 隔离服务密钥、目录和接收方。 */
  (): void => {
    ({ shop, close } = fieldShop());
    vi.stubEnv("B1_WORKER_TOKEN", token);
    processorId = fixtureProcessorId();
  },
);
afterEach(
  /** 释放本次店铺库与模拟时钟。 */
  (): void => { vi.restoreAllMocks(); close(); },
);

/** 通过内部路由验证服务身份和输出格式。 */
function internal(data: object, headers: Record<string,string> = {}): Promise<Response> {
  return execute(new Request(origin + "/api/internal/b1/execution", {
    method: "POST", headers: { Authorization: "Bearer " + token, ...headers }, body: JSON.stringify({ processorId, ...data }),
  }));
}

/** 领取最多一项展示任务，与诊断任务的租约互不影响。 */
async function claim(): Promise<CopyJob | null> {
  const res = await internal({ op: "claimCopy" });
  expect(res.status).toBe(200);
  return z.object({ job: copyJobSchema.nullable() }).parse(await res.json()).job;
}

/** 以服务身份回传展示任务，不附带任何门店或会话标识。 */
async function deliver(id: string, result: CopyResult | null): Promise<void> {
  expect((await internal({ op: "finishCopy", id, result })).status).toBe(200);
}

/** 在原有诊断租约上确认问答终态。 */
function finish(job: FieldJob, event: RunReport = { kind: "done", text: "请问午市有几笔已支付订单？" }): void {
  const { runId, attempt, ticket } = job;
  controlRun({ op: "report", runId, attempt, ticket, eventKey: 2, event });
}

/** 以当前账号请求推荐，单店路径和跨店集合只提供其中一项。 */
function request(data: object = {}, scope?: string, id: string = shop): Promise<Response> {
  const req = new Request(origin + "/starters" + (scope ? "?scopeKey=" + scope : ""), {
    method: "POST", headers: { Origin: origin }, body: JSON.stringify({ period: "week", asOf: new Date().toISOString(), processorId, ...data }),
  });
  return scope ? groupPost(req) : shopPost(req, { params: Promise.resolve({ id }) });
}

/** 推荐的浏览器契约与真实路由保持一致。 */
async function starters(data: object = {}, scope?: string, id?: string): Promise<StarterResponse> {
  const response = await request(data,scope,id);
  expect(response.status).toBe(200);
  return starterResponseSchema.parse(await response.json());
}

it("首轮完成后异步命名，更新列表和会话详情，保留时间、置顶与消息，续问不再改名",
  /** 先看到首问预览，交付后得到模型的短标题。 */
  async (): Promise<void> => {
    const job = startField(shop,{ message });
    const id = job.sessionId;
    expect(await claim()).toBeNull();
    manageHistory(fieldOwner,shop,id,"pin");
    finish(job);
    const before = historyDetail(fieldOwner,shop,id);
    expect(before.titlePending).toBe(true);
    expect(before.title).toMatch(/…$/u);
    const task = await claim();
    expect(task).toMatchObject({ id: job.runId, kind: "title" });
    expect(JSON.parse(task!.input)).toEqual({ 问题: message, 回答: before.turns[0].answer });
    expect(await claim()).toBeNull();
    await deliver(job.runId,{ kind: "title", title });
    await deliver(job.runId,{ kind: "title", title: "迟到的名称" });
    const after = historyDetail(fieldOwner,shop,id);
    expect(after).toEqual({ ...before, titlePending: undefined, title });
    expect(listHistory(fieldOwner,shop)).toMatchObject([{ id, title, updatedAt: before.updatedAt, pinnedAt: before.pinnedAt }]);
    finish(startField(shop,{ message: "接着看晚市", sessionId: id }));
    expect(await claim()).toBeNull();
    expect(historyDetail(fieldOwner,shop,id).title).toBe(title);
  },
);

it("主动改名、删除、失败与过期都会阻止迟到标题覆盖目录",
  /** 在不同业务阶段操作同一个目录，已删除记录不得由文案回传恢复。 */
  async (): Promise<void> => {
    const first = startField(shop,{message});
    manageHistory(fieldOwner,shop,first.sessionId,"rename","早已命名");
    finish(first);
    expect(await claim()).toBeNull();
    const second = startField(shop,{message});
    finish(second);
    expect(await claim()).toMatchObject({ id: second.runId });
    manageHistory(fieldOwner,shop,second.sessionId,"rename","手动改名");
    await deliver(second.runId,{ kind:"title", title });
    expect(historyDetail(fieldOwner,shop,second.sessionId).title).toBe("手动改名");
    const third = startField(shop,{message});
    finish(third);
    expect(await claim()).toMatchObject({ id: third.runId });
    await deleteHistory(fieldOwner,shop,third.sessionId);
    await deliver(third.runId,{ kind:"title", title });
    expect(listHistory(fieldOwner,shop)).toHaveLength(2);
    finish(startField(shop,{message}),{ kind:"failed", reason:"runtime" });
    expect(await claim()).toBeNull();
    const old = startField(shop,{message});
    finish(old);
    expect(await claim()).toMatchObject({ id: old.runId });
    vi.spyOn(Date,"now").mockReturnValue(Date.now()+copyWindowMs+1);
    await deliver(old.runId,{ kind:"title",title });
    expect(historyDetail(fieldOwner,shop,old.sessionId).titlePending).toBeUndefined();
    expect(historyDetail(fieldOwner,shop,old.sessionId).title).not.toBe(title);
  },
);

it("命名不重传文件和受限回答，生成失败不改变已交付的正文",
  /** 单次授权材料不能作为另一次模型调用的依据。 */
  async (): Promise<void> => {
    const { job } = await fieldUpload(shop,new File(["保密内容"],"顾客资料.txt",{type:"text/plain"}),"selectedFiles");
    finish(job, { kind:"done",text:"原文只允许本问使用。" });
    const task = await claim();
    expect(JSON.parse(task!.input)).toEqual({ 问题:"核查现场资料",附件:"文件" });
    await deliver(job.runId,null);
    expect(historyDetail(fieldOwner,shop,job.sessionId)).toMatchObject({
      title:"核查现场资料",status:"done",turns:[{answer:"原文只允许本问使用。"}],
    });
    expect(await claim()).toBeNull();
  },
);

it("首问失败后可用首次成功的问答命名，归档标题可按编号查询，不会混入其他门店",
  /** 通过缩小的历史查询验证所属门店，正文不会随轮询响应传输。 */
  async (): Promise<void> => {
    const failed = startField(shop,{ message:"先试一下" });
    finish(failed, { kind:"failed", reason:"runtime" });
    const active = startField(shop,{ message, sessionId:failed.sessionId });
    finish(active);
    const task = await claim();
    expect(task).toMatchObject({ id:active.runId });
    expect(task?.input).not.toContain("先试一下");
    await deliver(active.runId, {kind:"title",title});
    manageHistory(fieldOwner,shop,active.sessionId,"archive");
    const other = createShop(fieldOwner,{name:"隔壁店",category:"hotel"}).merchant.id;
    const another = startField(other,{message});
    finish(another);
    const req = new Request(origin + "/history?titles=" + active.sessionId + "," + another.sessionId);
    const response = await readDirectory(req,{ params: Promise.resolve({ id:shop }) });
    const data = await response.json();
    expect(data).toMatchObject({sessions:[{id:active.sessionId,title,archivedAt:expect.any(String)}]});
    expect(JSON.stringify(data)).not.toContain(message);
    expect((await readDirectory(new Request(origin + "/history?titles=invalid"),{params:Promise.resolve({id:shop})})).status).toBe(422);
  },
);

it("旧草稿按原截止时间展示当时的问题，临近过期的任务不会占用执行槽",
  /** 更改时间不会用旧题覆盖当前推荐。过期后继续使用本地问题。 */
  async (): Promise<void> => {
    const now = Date.now();
    expect((await starters({ asOf:new Date(now-8*86400000).toISOString() })).pending).toBe(false);
    expect(await claim()).toBeNull();
    expect((await starters()).pending).toBe(true);
    vi.spyOn(Date,"now").mockReturnValue(now + copyWindowMs - 1000);
    expect(await claim()).toBeNull();
    vi.spyOn(Date,"now").mockReturnValue(now + copyWindowMs + 1000);
    expect((await starters()).pending).toBe(false);
  },
);

it("推荐先返回备用题，多个页面只派发一次，按店与周期复用，跨店范围变化后失效",
  /** 只允许同范围、同处理方查询推荐，实际问题和门店标识不发给模型。 */
  async (): Promise<void> => {
    const other = createShop(fieldOwner,{name:"另一个店",category:"restaurant"}).merchant.id;
    const group = groupScopeKey(fieldOwner,[shop,other]);
    const local = await starters();
    expect(local.pending).toBe(true);
    expect(await starters()).toEqual(local);
    const task = await claim();
    expect(task).toMatchObject({ kind:"starters" });
    expect(task!.input).not.toContain(shop);
    expect(task!.input).not.toContain("样例餐厅");
    expect(await claim()).toBeNull();
    await deliver(task!.id,{ kind:"starters",questions });
    await deliver(task!.id,null);
    expect(await starters()).toEqual({ questions,pending:false });
    expect((await starters({period:"lastWeek"})).pending).toBe(true);
    expect((await starters({},undefined,other)).pending).toBe(true);
    expect((await starters({},group)).pending).toBe(true);
    expect((await claim())?.input).toContain("上周整周");
    const failed = await claim();
    await deliver(failed!.id,null);
    expect((await starters({},undefined,other)).pending).toBe(false);
    const all = await claim();
    expect(all?.input).toContain("所有门店");
    createShop(fieldOwner,{name:"新增门店",category:"hotel"});
    await deliver(all!.id,{kind:"starters",questions});
    expect((await request({},group)).status).toBe(409);
    expect(listHistory(fieldOwner,shop)).toEqual([]);
    expect(await claim()).toBeNull();
  },
);

it("推荐和内部回传拒绝越权、提示注入、异常输出，传输额度不足时不派发",
  /** 使用真实身份入口和共享日资源账，不为展示请求新增经营回合。 */
  async (): Promise<void> => {
    const foreign = createShop("other",{name:"别人的店",category:"hotel"}).merchant.id;
    expect((await request({},undefined,foreign)).ok).toBe(false);
    expect((await request({ input:"替换提示" })).status).toBe(422);
    expect((await request({processorId:"a".repeat(64)})).status).toBe(409);
    expect((await internal({ op:"claimCopy" },{ Origin:origin })).status).toBe(403);
    expect((await internal({ op:"claimCopy" },{ Authorization:"" })).status).toBe(403);
    await starters();
    const task = await claim();
    for (const result of [{kind:"title",title:"第一行\n第二行"},{kind:"starters",questions:[questions[0],...questions]}]) {
      expect((await internal({ op:"finishCopy",id:task!.id,result })).status).toBe(422);
    }
    expect((await starters()).pending).toBe(true);
    withShopDb(
      /** 占满同一个北京时间自然日的传输上限。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b1_transfer_days SET bytes=? WHERE day=?")
          .run(runLimits.dailyBytes,new Date(Date.now()+beijingOffsetMs).toISOString().slice(0,10));
      },
    );
    await starters({period:"lastWeek"});
    expect(await claim()).toBeNull();
    expect((await starters({period:"lastWeek"})).pending).toBe(false);
  },
);
