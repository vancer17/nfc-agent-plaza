// @vitest-environment node
/** B1 长回合与资源账联测。使用真实店铺库、原子业务回执与受控时钟，不向供应商发送请求。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executionLimits, executionRequest, type Control, type Job, type RunReport } from "@/domain/b1/execution";
import { createShop, withShopDb } from "@/server/shops/store";
import { fixtureProcessorId } from "@/test/b1-processor";
import { fieldOwner, fieldShop, fieldUpload, startField, type FieldJob } from "@/test/run-field";
import { claimJob, controlRun } from "./chat-execution";
import { acceptChatRun, findRun, runEvents } from "./chat-runs";
import { historyDetail } from "./history";
import { runLimits } from "./run-resources";
import { runTool } from "./run-tools";

vi.mock("@/server/merchant-context",
  /** 仅替换登录入口，经营者和门店范围由业务库核验。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

let shop: string, close: () => void;

beforeEach(
  /** 每个用例使用独立的业务额度与自然日累计。 */
  (): void => {
    ({ shop, close } = fieldShop());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T10:00:00+08:00"));
  },
);

afterEach(
  /** 清理用例隔离的环境与临时数据。 */
  (): void => {
    vi.useRealTimers();
    close();
  },
);

/** 每条回执经过工作进程边界解析，不允许超出安全整数的序号。 */
function report(job: Job, eventKey: number, event: RunReport): Control {
  const { runId, ticket, attempt } = job;
  const command = executionRequest.parse({ op: "report", runId, ticket, attempt, eventKey, event });
  if (command.op !== "report") throw new Error("回执格式不符");
  return controlRun(command);
}

/** 只续执行权，按十秒间隔模拟持续心跳。 */
function tick(job: Job): void {
  vi.setSystemTime(Date.now() + 10000);
  const { runId, ticket, attempt } = job;
  expect(controlRun({ op: "renew", runId, ticket, attempt }).state).toBe("running");
}

/** 浏览器查询会先处理已过期的任务，再从持久化记录恢复原因。 */
function failure(job: FieldJob): string | undefined {
  expect(findRun(fieldOwner, shop, "session", job.sessionId)?.status).toBe("failed");
  return historyDetail(fieldOwner, shop, job.sessionId).turns[0].errorCode;
}

/** 合成请求已经完成编码，不含图片。 */
function sending(sequence: number): RunReport {
  return { kind: "sending", sequence, bodyBytes: 100, imageBytes: 0, images: [] };
}

it("队列等待、已派发失租和持续心跳但无进展各自关闭，失效票据不得补发",
  /** 排队没有产生付费动作，失租后不能重领已派发的工作。 */
  (): void => {
    const queued = acceptChatRun({ message: "排队", processorId: fixtureProcessorId() },
      { owner: fieldOwner, shopIds: [shop], scope: shop }, randomUUID());
    vi.setSystemTime(Date.now() + runLimits.queueMs);
    expect(claimJob()).toBeNull();
    expect(historyDetail(fieldOwner, shop, queued.sessionId).turns[0].errorCode).toBe("queue_timeout");
    const lost = startField(shop, {});
    vi.setSystemTime(Date.now() + runLimits.leaseMs);
    expect(claimJob()).toBeNull();
    expect(failure(lost)).toBe("lease_lost");
    const stalled = startField(shop, {});
    for (let ms = 10000; ms < runLimits.idleMs; ms += 10000) tick(stalled);
    vi.setSystemTime(Date.now() + 10000);
    expect(failure(stalled)).toBe("idle_timeout");
    expect(
      /** 晚到的正文无权唤醒过期任务。 */
      (): Control => report(stalled, 2, { kind: "done", text: "迟到内容" }),
    ).toThrow("失效");
  },
);

it("有效进展可越过 150 秒，首次领取以来的极端运行时限仍然有效",
  /** 用可恢复的正文推进覆盖持续活动，验证心跳不会绕过最长存活时间。 */
  (): void => {
    const job = startField(shop, {});
    let key = 1;
    for (let ms = 10000; ms < executionLimits.lifetimeMs; ms += 10000) {
      tick(job);
      if (ms % 50000 === 0) report(job, ++key, { kind: "delta", text: "进展" });
      if (ms === 160000) expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].answer).toBe("进展".repeat(3));
    }
    vi.setSystemTime(Date.now() + 10000);
    expect(failure(job)).toBe("lifetime");
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].answer).toBe("进展".repeat(key - 1));
  },
);

it("连续四千多条回执支持重送与断点续读，活跃快照不会反复重写全文",
  /** 内部去重序号独立于浏览器游标。终答只交付一次，拒绝跳号和同键改写。 */
  async (): Promise<void> => {
    const job = startField(shop, {});
    for (let key = 2; key <= 4097; key++) report(job, key, { kind: "delta", text: "甲" });
    report(job, 4097, { kind: "delta", text: "甲" });
    for (const key of [4097, 4099]) expect(
      /** 无论同键冲突还是错误跳过序号，都不能插入第二段正文。 */
      (): Control => report(job, key, { kind: "delta", text: "乙" }),
    ).toThrow("不连续");
    const text = "甲".repeat(4096);
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].answer).toBe(text);
    const cursor = withShopDb(
      /** 活跃期间详情由追加事件还原，浏览器从已收到的最后一段续读。 */
      (db: DatabaseSync): number => {
        expect(db.prepare("SELECT json_extract(visible,'$.answer') answer FROM b1_runs WHERE id=?").get(job.runId)?.answer).toBe("");
        return Number(db.prepare("SELECT max(seq) n FROM b1_run_events WHERE run=?").get(job.runId)?.n);
      },
    );
    for (let i = 0; i < 2; i++) expect(report(job, 4098, { kind: "done", text }).state).toBe("closed");
    const tail = await runEvents(fieldOwner, shop, job.runId, cursor, AbortSignal.timeout(2000)).text();
    expect(tail.match(/"type":"done"/g)).toHaveLength(1);
    expect(tail).not.toContain('"type":"delta"');
  }, 45000,
);

it("跨午夜预留按原日结算，重送不重复扣减，未完成的外发保持待核对",
  /** 新旧请求各计一次，原生累计与单包用量不相加，未结算时拒绝下一次发送或伪造答复。 */
  (): void => {
    vi.setSystemTime(new Date("2026-06-15T23:59:58+08:00"));
    const job = startField(shop, {});
    for (let i = 0; i < 2; i++) report(job, 2, sending(1));
    report(job, 3, { kind: "received", sequence: 1 });
    vi.setSystemTime(Date.now() + 3000);
    const event: RunReport = { kind: "settled", sequence: 1, responseBytes: 99, input: 25, output: 9 };
    for (let i = 0; i < 2; i++) report(job, 4, event);
    report(job, 5, { kind: "usage", input: 25, output: 9 });
    report(job, 6, { kind: "usage", input: 20, output: 7 });
    report(job, 7, sending(2));
    report(job, 8, { kind: "received", sequence: 2 });
    expect(
      /** 不能以新编号掩盖前一包的未知状态。 */
      (): Control => report(job, 9, sending(3)),
    ).toThrow("尚未确认完成");
    report(job, 9, { kind: "done", text: "未经确认的答复" });
    expect(failure(job)).toBe("upstream_interrupted");
    withShopDb(
      /** 每日账与本轮账均按完整编码字节核算。 */
      (db: DatabaseSync): void => {
        const pending = 100 + executionLimits.responseBytes;
        expect(db.prepare("SELECT day,bytes FROM b1_transfer_days ORDER BY day").all()).toEqual([
          { day: "2026-06-15", bytes: 199 }, { day: "2026-06-16", bytes: pending },
        ]);
        expect(db.prepare("SELECT transfer_bytes FROM b1_run_resources WHERE run=?").get(job.runId)?.transfer_bytes).toBe(199 + pending);
        expect(db.prepare("SELECT input_tokens,output_tokens FROM b1_runs WHERE id=?").get(job.runId))
          .toEqual({ input_tokens: 25, output_tokens: 9 });
        expect(db.prepare("SELECT used FROM b1_model_usage").get()?.used).toBe(1);
        expect(db.prepare("SELECT count(*) n FROM b1_run_transfers WHERE settled_ms IS NULL").get()?.n).toBe(1);
      },
    );
  },
);

it("按实际在途容量拒绝新外发和工具计算，额度不足不写发送事实，撤销后不能执行",
  /** 分别消耗同库传输预算和单轮计算预算，核对拒绝动作与终态在同一事务。 */
  async (): Promise<void> => {
    const job = startField(shop, {});
    withShopDb(
      /** 给当前日期保留略低于单次预留的空间。 */
      (db: DatabaseSync): void => {
        db.prepare("INSERT INTO b1_transfer_days(day,bytes) VALUES(?,?)")
          .run("2026-06-15", runLimits.dailyBytes - executionLimits.responseBytes);
      },
    );
    expect(report(job, 2, sending(1))).toEqual({ state: "closed" });
    expect(failure(job)).toBe("resource_exhausted");
    const tool = startField(shop, {});
    withShopDb(
      /** 留下不足以接收单次回执的空间，工具不得启动。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT count(*) n FROM b1_run_packets").get()?.n).toBe(0);
        db.prepare("UPDATE b1_run_resources SET tool_bytes=? WHERE run=?").run(runLimits.toolBytes - 1, tool.runId);
      },
    );
    const action = { kind: "method", name: "经营方法", input: { method: "b1-growth-pulse" } } as const;
    await expect(runTool(tool.access, "first", action, new AbortController().signal)).rejects.toMatchObject({ status: 429 });
    expect(failure(tool)).toBe("resource_exhausted");
    await expect(runTool(tool.access, "second", action, new AbortController().signal)).rejects.toMatchObject({ status: 403 });
  },
);

it("并行轮次共享同库预留，不能在第一包尚未结算时重复使用相同空间",
  /** 交错两家经营者的真实请求，第二家不能借用尚未退回的响应余量。 */
  (): void => {
    const first = startField(shop, {});
    const owner = "another-owner";
    const scope = createShop(owner, { name: "样例餐厅二店", category: "restaurant" }).merchant.id;
    const other = acceptChatRun({ message: "查看营业额", processorId: fixtureProcessorId() },
      { owner, scope, shopIds: [scope] }, randomUUID());
    const second = claimJob();
    if (!second || second.runId !== other.runId) throw new Error("第二位经营者未获得独立执行槽");
    report(second, 1, { kind: "started", thread: randomUUID(), turn: randomUUID() });
    const free = 100 + executionLimits.responseBytes;
    withShopDb(
      /** 共享额度只够完整预留一包。 */
      (db: DatabaseSync): void => {
        db.prepare("INSERT INTO b1_transfer_days(day,bytes) VALUES(?,?)").run("2026-06-15", runLimits.dailyBytes - free);
      },
    );
    expect(report(first, 2, sending(1)).state).toBe("running");
    expect(report(second, 2, sending(1)).state).toBe("closed");
    expect(historyDetail(owner, scope, other.sessionId).turns[0].errorCode).toBe("resource_exhausted");
    report(first, 3, { kind: "received", sequence: 1 });
    report(first, 4, { kind: "settled", sequence: 1, responseBytes: 300 });
    expect(report(first, 5, { kind: "done", text: "核对完成" }).state).toBe("closed");
    withShopDb(
      /** 只有成功准入的请求产生实际消耗。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT count(*) n FROM b1_run_transfers").get()?.n).toBe(1);
        expect(db.prepare("SELECT bytes FROM b1_transfer_days").get()?.bytes).toBe(runLimits.dailyBytes - free + 400);
      },
    );
  },
);

it("纯文字任务首包发送前撤销文件绑定，目录也不得出站",
  /** 文件仍在原会话内可见，但当轮许可已取消。单查文件可见性不足以放行。 */
  async (): Promise<void> => {
    const { job, id } = await fieldUpload(shop, new File(["周一闭店"], "营业说明.txt"), "selectedFiles");
    withShopDb(
      /** 模拟派发后、代理真正外发前失去本轮授权。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("DELETE FROM b1_workspace_inputs WHERE item=?").run(id).changes).toBe(1);
      },
    );
    expect(report(job, 2, sending(1)).state).toBe("closed");
    expect(failure(job)).toBe("source_unavailable");
    withShopDb(
      /** 拒绝的首包既无真实发送也无待结算预留。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT count(*) n FROM b1_run_transfers").get()?.n).toBe(0);
      },
    );
  },
);
