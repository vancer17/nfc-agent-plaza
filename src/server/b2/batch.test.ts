// @vitest-environment node
/** B2 手动批次在隔离门店中测试真实入队、关闭页面、重领、版本及审核约束。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/b2/batch/route";
import { b2BatchState, type B2BatchItem, type B2Task } from "@/domain/b2/schema";
import { recordVisit } from "@/server/shops/activity";
import { createShop, saveShop } from "@/server/shops/store";
import { applyB2Batch, getB2BatchProgress } from "./batch";
import { b2DeliverySchema } from "./delivery";
import { claimB2Draft, releaseB2Draft } from "./queue";
import {
  B2_RUN_LEASE_MS, beginB2Run, createB2Task, failB2Run, finishB2Run, getB2GenerationContext, getB2Task, getB2Workspace,
  importB2Reviews, patchB2Task, reviewB2Tasks, saveB2Preferences, withB2Db,
} from "./repository";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const token = "b".repeat(64);
const owner = createHash("sha256").update(token).digest("hex");
const result = b2DeliverySchema.parse({ canDeliver: true, needsHuman: false, draft: "谢谢您分享这次体验。" });
let directory: string, shopId: string, cardId: string;

beforeEach(() => {
  vi.useFakeTimers();
  directory = mkdtempSync(join(tmpdir(), "b2-batch-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const draft = createShop(owner, { name: "批量回复测试店", category: "other" });
  shopId = draft.merchant.id;
  cardId = saveShop(owner, shopId, { ...draft, enabledApps: ["a1"], status: "active" }).cards[0].cardId;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** 按未创建任务的页面快照发起操作。 */
function feedback(score = 5, text = "很满意这次体验。"): B2BatchItem {
  const feedbackId = randomUUID();
  recordVisit(cardId, feedbackId, { score, text, itemId: null, tagIds: [], contentKind: "original" });
  return { feedbackId };
}

/** 商家提交决定或撤销时只提供任务身份和看到的两个版本。 */
function versions({ id, revision, draftVersion }: B2Task): NonNullable<B2BatchItem["task"]> {
  return { id, revision, draftVersion };
}

/** 已建任务的原评选择还需绑定原评编号。 */
function snapshot(task: B2Task): B2BatchItem {
  return { feedbackId: task.review.id, task: versions(task) };
}

function start(items: B2BatchItem[]) {
  const response = applyB2Batch(owner, { shopId, action: "draft", items });
  if (!response.batchId || !response.tasks) throw new Error("缺少批次编号或任务。");
  return { batchId: response.batchId, tasks: response.tasks, progress: response.progress };
}

it("批量起草覆盖所有星级及无评分平台评价，开关变化不取消手动队列，不自动采用", /** 核验批次的资料许可及交付。 */ (): void => {
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 0, autoDraft: false });
  const items = [1, 2, 3, 4, 5].map(n => feedback(n));
  const imported = importB2Reviews(owner, shopId, [{ platform: "xiaohongshu", text: "谢谢耐心解答。", score: null }]);
  items.push({ feedbackId: imported.feedbackId! });
  expect(claimB2Draft()).toBeNull();
  const { batchId, progress } = start(items);
  expect(progress).toMatchObject({ batchId, total: 6, queued: 6, running: 0, ready: 0 });
  expect(() => start(items)).toThrow(/刷新/);
  const first = claimB2Draft()!;
  expect(first.task.automation?.batchId).toBe(batchId);
  expect(claimB2Draft()).toBeNull();
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 1, autoDraft: true, autoScores: [1] });
  saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 2, autoDraft: false });
  expect(getB2Workspace(owner, shopId, 1, "pending", { status: "ready" })).toMatchObject({
    total: 0, activeBatches: [{ batchId, queued: 5, running: 1 }],
  });
  finishB2Run(owner, first.task.id, first.runId, result);
  for (let i = 1; i < items.length; i++) {
    const claim = claimB2Draft()!;
    expect(claim.task.review.id).toBe(items[i].feedbackId);
    const context = getB2GenerationContext(owner, claim.task);
    expect(context.findRelatedFeedback).toBeUndefined();
    finishB2Run(owner, claim.task.id, claim.runId, result);
  }
  expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ ready: 6, queued: 0, running: 0 });
  const data = getB2Workspace(owner, shopId);
  expect(data).toMatchObject({ activeBatches: [], pendingCount: 6, historyCount: 0 });
  for (const task of data.tasks) {
    expect(b2BatchState(task.review, task)).toBe("adopt");
    expect(task).toMatchObject({ manuallyRepliedAt: null, decision: null, draft: result.draft, draftVersion: 1 });
  }
  expect(claimB2Draft()).toBeNull();
});

it("批次已生成的待核实稿计入就绪，仍需逐条人工审核",
  /** 审校通过时，正文、核实要求与批次终态一起写入。 */
  (): void => {
    const { batchId } = start([feedback()]);
    const claim = claimB2Draft();
    if (!claim) throw new Error("缺少批次运行。");
    const flagged = finishB2Run(owner, claim.task.id, claim.runId, b2DeliverySchema.parse({ ...result, needsHuman: true }));
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ total: 1, running: 0, ready: 1, failed: 0 });
    expect(getB2Task(owner, flagged.id)).toMatchObject({ draft: result.draft, analysis: { needsHuman: true }, questions: [] });
    expect(b2BatchState(flagged.review, flagged)).toBe("blocked");
    const command = { shopId, action: "adopt", scope: "batch", items: [snapshot(flagged).task] };
    expect(/** 服务端按已存标记复核资格。 */ (): B2Task[] => reviewB2Tasks(owner, command)).toThrow(/单独核实/);
    expect(reviewB2Tasks(owner, { ...command, scope: "single" })[0].decision?.kind).toBe("adopt");
  });

it("批次终态写入失败时，正文、核实标记和租约必须一起回滚",
  /** 在隔离库里只拦截终态更新，验证真实事务不会留下部分交付。 */
  (): void => {
    const { batchId } = start([feedback()]);
    const claim = claimB2Draft();
    if (!claim) throw new Error("缺少批次运行。");
    withB2Db(/** 在更新任务行之后模拟批次表无法写入。 */ (db: DatabaseSync): void => {
      db.exec(`CREATE TRIGGER reject_ready BEFORE UPDATE OF outcome ON b2_draft_batch_items
        WHEN NEW.outcome='ready' BEGIN SELECT RAISE(ABORT,'批次不可写'); END`);
    });
    const reviewed = b2DeliverySchema.parse({ ...result, needsHuman: true });
    expect(/** 批次失败必须传回调用方。 */ (): B2Task => finishB2Run(owner, claim.task.id, claim.runId, reviewed)).toThrow(/批次不可写/);
    expect(getB2Task(owner, claim.task.id)).toEqual(claim.task);
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ total: 1, running: 1, ready: 0 });
  });

it("无稿和手写稿只能明确逐条跳过，旧请求、伪造审校和多项单条请求均不能绕过",
  /** 通过批次 HTTP 入口区分单条与批量意图，撤销时允许处理没有审校依据的旧决定。 */
  async (): Promise<void> => {
    saveB2Preferences(owner, { shopId, voice: "", examples: [], version: 0, autoDraft: false });
    const fresh = feedback(), other = feedback(), risk = feedback(5, "扣了两次钱");
    /** 刻意允许提交非法对象，由真实请求契约判定授权范围。 */
    function skip(items: unknown[], scope?: string): Promise<Response> {
      return POST(new Request("http://site.test/api/b2/batch", {
        method: "POST", headers: { cookie: "shop_manager=" + token, origin: "http://site.test" },
        body: JSON.stringify({ shopId, action: "skip", scope, items }),
      }));
    }
    expect((await skip([fresh])).status).toBe(409);
    expect((await skip([fresh], "batch")).status).toBe(409);
    expect((await skip([fresh, other], "single")).status).toBe(422);
    expect((await skip([fresh], "unknown")).status).toBe(422);
    expect((await skip([risk], "single")).status).toBe(409);
    expect(/** 需核实项目阻止整批排队。 */ (): void => { start([fresh, risk]); }).toThrow(/单独处理/);
    expect(/** 不存在的原评使此前已入队的项目回滚。 */ (): void => {
      start([fresh, { feedbackId: randomUUID() }]);
    }).toThrow(/找不到/);
    expect(/** 其他经营者无权启动任务。 */ (): void => {
      applyB2Batch("stranger", { shopId, action: "draft", items: [fresh] });
    }).toThrow(/找不到/);
    expect(getB2Workspace(owner, shopId).tasks).toHaveLength(0);

    const prior = createB2Task(owner, { shopId, ...other, mode: "feedback" });
    const saved = patchB2Task(owner, prior.id, { action: "save_draft", revision: prior.revision, draft: "已写好的回复。" });
    expect(b2BatchState(saved.review, saved)).toBe("single");
    const item = snapshot(saved);
    const reviewedDraft = { revision: saved.revision, draftVersion: saved.draftVersion, fields: [] };
    expect((await skip([{ ...item, task: { ...item.task, reviewedDraft } }])).status).toBe(422);
    expect((await skip([item])).status).toBe(409);
    expect((await skip([snapshot(prior)], "single")).status).toBe(409);
    expect(/** 已有手写稿不能用批量起草覆盖。 */ (): void => { start([fresh, item]); }).toThrow(/重新选择/);
    expect(getB2Task(owner, saved.id)).toEqual(saved);
    const decisions: B2Task[] = [];
    for (const selected of [fresh, item]) {
      const response = await skip([selected], "single");
      expect(response.status).toBe(200);
      const { tasks }: { tasks: B2Task[] } = await response.json();
      expect(tasks).toMatchObject([{ decision: { kind: "skip" }, automation: null, run: null }]);
      decisions.push(tasks[0]);
    }
    expect(decisions[0].decision?.draft).toBe("");
    expect(decisions[1].decision?.draft).toBe(saved.draft);
    reviewB2Tasks(owner, { shopId, scope: "batch", action: "reopen", items: decisions.map(versions) });
    expect(getB2Workspace(owner, shopId)).toMatchObject({ historyCount: 0, pendingCount: 3 });
    expect(claimB2Draft()).toBeNull();
  });

it("已审校稿允许批量跳过，夹入无稿或已编辑稿时整批回滚",
  /** 从实际队列领取并交付，模拟旧页面在审校完成前选择，及另一窗口在选中后改稿。 */
  (): void => {
    const fresh = feedback();
    const { tasks } = start([feedback(), feedback()]);
    const reviewed: B2Task[] = [];
    for (const task of tasks) {
      const claim = claimB2Draft();
      if (!claim || claim.task.id !== task.id) throw new Error("未取得本批次的起草运行。");
      reviewed.push(finishB2Run(owner, task.id, claim.runId, result));
    }
    const [first, second] = reviewed;
    const command = { shopId, action: "skip", scope: "batch", items: reviewed.map(snapshot) };
    expect(/** 不能把最初选中的排队任务直接转成新稿决定。 */ (): void => {
      applyB2Batch(owner, { ...command, items: tasks.map(snapshot) });
    }).toThrow(/已有更新/);
    expect(/** 混入未建任务的反馈，先写的决定和临时创建的任务一并回滚。 */ (): void => {
      applyB2Batch(owner, { ...command, items: [snapshot(first), fresh] });
    }).toThrow(expect.objectContaining({ status: 409 }));
    expect(getB2Workspace(owner, shopId).tasks).toHaveLength(2);
    expect(getB2Task(owner, first.id)).toEqual(first);

    const skipped = applyB2Batch(owner, command).tasks;
    if (!skipped) throw new Error("未返回本批次的跳过结果。");
    expect(skipped).toMatchObject([{ decision: { kind: "skip" } }, { decision: { kind: "skip" } }]);
    const [restored, other] = reviewB2Tasks(owner, { shopId, scope: "batch", action: "reopen", items: skipped.map(versions) });
    const edited = patchB2Task(owner, second.id, { action: "save_draft", revision: other.revision, draft: "手动更新。" });
    for (const last of [other, edited]) {
      expect(/** 旧页面缺少范围时仍按批量处理，过期快照和已失效的审校资格都不能放行。 */ (): void => {
        applyB2Batch(owner, { shopId, action: "skip", items: [snapshot(restored), snapshot(last)] });
      }).toThrow(expect.objectContaining({ status: 409 }));
      expect(getB2Task(owner, restored.id)).toEqual(restored);
      expect(getB2Task(owner, edited.id)).toEqual(edited);
    }
    expect(applyB2Batch(owner, { shopId, action: "skip", items: [snapshot(restored)] }).tasks)
      .toMatchObject([{ decision: { kind: "skip" } }]);
  });

it("批次不能将失败的商家补充改为默认起草，接管普通起草时旧请求失效",
  /** 经过真实批次提交、领取及失败，核对两类重试凭证彼此隔离。 */
  (): void => {
    const first = createB2Task(owner, { shopId, mode: "feedback", ...feedback() });
    const second = createB2Task(owner, { shopId, mode: "feedback", ...feedback() });
    const revise = beginB2Run(owner, first.id, { action: "revise", revision: first.revision, message: "重点回应服务体验。" });
    const draft = beginB2Run(owner, second.id, { action: "draft", revision: second.revision });
    if (!revise.run || !draft.run || !draft.request) throw new Error("缺少详情执行凭证。");
    const pending = failB2Run(owner, first.id, revise.run.id, "改写失败。");
    const ready = failB2Run(owner, second.id, draft.run.id, "起草失败。");
    expect(/** 不合格条目导致本批完整回滚。 */ (): void => {
      start([snapshot(ready), snapshot(pending)]);
    }).toThrow(/单独处理/);
    expect(getB2Task(owner, first.id)).toEqual(pending);
    expect(getB2Task(owner, second.id)).toEqual(ready);
    expect(claimB2Draft()).toBeNull();
    const { tasks, batchId } = start([snapshot(ready)]);
    expect(tasks[0].request).toBeNull();
    const requestId = draft.request.id;
    expect(/** 旧起草的编号不能抢占新批次。 */ (): B2Task => beginB2Run(owner, second.id,
      { action: "retry", revision: tasks[0].revision, requestId })).toThrow(/失效/);
    const claim = claimB2Draft();
    if (!claim) throw new Error("普通起草失败后应可显式入队。");
    expect(claim.task.request).toBeNull();
    releaseB2Draft(claim, "本批未交付。", false);
    const failed = getB2Task(owner, second.id);
    expect(failed.request).toBeNull();
    expect(/** 批次失败不恢复原详情请求。 */ (): B2Task => beginB2Run(owner, second.id,
      { action: "retry", revision: failed.revision, requestId })).toThrow(/失效/);
    expect(getB2BatchProgress(owner, { shopId, batchId }).retryItems).toEqual([snapshot(failed)]);
  });

it("跨批次取消只停止仍在本批的条目，保留已生成和人工接管的内容，拒绝迟到回写", /** 详情接管后批次不再拥有执行权。 */ (): void => {
  const { batchId, tasks } = start([feedback(), feedback(), feedback(), feedback(), feedback()]);
  const other = start([feedback()]);
  const one = claimB2Draft()!;
  finishB2Run(owner, one.task.id, one.runId, result);
  const running = claimB2Draft()!;
  const edited = patchB2Task(owner, tasks[2].id, { action: "save_draft", revision: tasks[2].revision, draft: "人工回复。" });
  const manual = beginB2Run(owner, tasks[3].id, { action: "revise", revision: tasks[3].revision, message: "请简短一些" });
  expect(() => applyB2Batch("other", { shopId, action: "cancel", batchId })).toThrow(/找不到/);
  expect(() => getB2BatchProgress(owner, { shopId: randomUUID(), batchId })).toThrow(/找不到/);
  const cancel = () => applyB2Batch(owner, { shopId, action: "cancel", batchId });
  expect(cancel().progress).toMatchObject({ ready: 1, cancelled: 4, queued: 0, running: 0 });
  expect(cancel().progress).toMatchObject({ ready: 1, cancelled: 4 });
  expect(() => finishB2Run(owner, running.task.id, running.runId, result)).toThrow(/未覆盖/);
  expect(getB2Task(owner, edited.id)).toEqual(edited);
  expect(getB2Task(owner, manual.id)).toEqual(manual);
  expect(claimB2Draft()?.task.automation?.batchId).toBe(other.batchId);
});

it("重领与退避保留批次，只有失败且未被编辑的版本可以直接重试", /** 以测试时钟区分到期待领时间与退避时间。 */ (): void => {
  const { batchId } = start([feedback(), feedback()]);
  const first = claimB2Draft()!;
  vi.advanceTimersByTime(B2_RUN_LEASE_MS + 1);
  const second = claimB2Draft()!;
  releaseB2Draft(second, "无法生成", false);
  const held = claimB2Draft()!;
  expect(held.task.id).toBe(first.task.id);
  expect(held.queueWaitMs).toBe(1);
  expect(held.task.automation?.batchId).toBe(batchId);
  expect(/** 首次运行已失去写入权。 */ (): B2Task => finishB2Run(owner, first.task.id, first.runId, result)).toThrow(/未覆盖/);
  releaseB2Draft(held, "服务繁忙", true);
  expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ queued: 1, failed: 1 });
  const retryAt = getB2Task(owner, held.task.id).automation?.nextAt;
  if (retryAt === undefined) throw new Error("未保留本批退避时间。");
  vi.setSystemTime(retryAt + 50);
  const resumed = claimB2Draft();
  if (!resumed) throw new Error("退避结束后未领取到原批次任务。");
  expect(resumed.queueWaitMs).toBe(50);
  releaseB2Draft(resumed, "无法生成", true);
  const failed = getB2BatchProgress(owner, { shopId, batchId });
  expect(failed.retryItems).toHaveLength(2);
  const saved = failed.retryItems![0].task!;
  patchB2Task(owner, saved.id, { action: "save_draft", revision: saved.revision, draft: "已手写。" });
  expect(/** 旧批次快照不能重跑已编辑的任务。 */ (): void => { start(failed.retryItems!); }).toThrow(/已有更新/);
  const remaining = getB2BatchProgress(owner, { shopId, batchId });
  expect(remaining.retryItems).toHaveLength(1);
  const retry = start(remaining.retryItems!);
  expect(retry.batchId).not.toBe(batchId);
  expect(getB2BatchProgress(owner, { shopId, batchId })).toEqual({
    batchId, queued: 0, running: 0, total: 2, failed: 2, ready: 0, cancelled: 0,
  });
  const claim = claimB2Draft()!;
  expect(claim.task.automation?.attempts).toBe(1);
});

it("批次队首被误写成另一任务的快照时只取消错配行，后续任务仍能正常领取",
  /** 构造同一经营者内的历史错配，验证调度器使用数据库行编号而非快照内的目标。 */
  (): void => {
    const { batchId, tasks } = start([feedback(), feedback()]);
    const [broken, valid] = tasks;
    withB2Db(
      /** 第一行保留原始主键及反馈关联，快照错误地指向仍在排队的第二行。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b2_reply_tasks SET payload=? WHERE id=?").run(JSON.stringify(valid), broken.id);
      },
    );
    expect(claimB2Draft()).toBeNull();
    expect(getB2Task(owner, valid.id)).toEqual(valid);
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ cancelled: 1, queued: 1 });
    const next = claimB2Draft();
    if (!next) throw new Error("应能继续处理有效的批次项");
    expect(next.task.id).toBe(valid.id);
    finishB2Run(owner, valid.id, next.runId, result);
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({ ready: 1, cancelled: 1, queued: 0 });
  },
);

it.each(["原评内容", "批次终态"])("运行中%s发生变化时，只持有原运行编号不能读取资料或提交结果",
  /** 模拟数据库中已不再匹配的记录，特意保留旧运行编号，验证每个边界都复查当前关联。 */
  (change: string): void => {
    const item = feedback();
    const { batchId } = start([item]);
    const claim = claimB2Draft();
    if (!claim) throw new Error("应当可以领取本次批量任务");
    const context = getB2GenerationContext(owner, claim.task);
    withB2Db(
      /** 独立连接更新权威记录，生成器不会收到本进程的取消通知。 */
      (db: DatabaseSync): void => {
        if (change === "原评内容") {
          db.prepare("UPDATE store_feedback SET payload=json_set(payload,'$.text',?) WHERE visit=?")
            .run("更新后的顾客反馈", item.feedbackId);
        } else {
          db.prepare("UPDATE b2_draft_batch_items SET outcome='cancelled' WHERE task=? AND batch=?")
            .run(claim.task.id, batchId);
        }
      },
    );
    expect(context.isActive()).toBe(false);
    expect(/** 预先取得的工具同样失效。 */ (): void => { context.readStore({ fields: ["profile"] }); }).toThrow(/更新/);
    expect(/** 新取上下文同样需要有效关联。 */ (): void => {
      getB2GenerationContext(owner, claim.task);
    }).toThrow(/更新/);
    releaseB2Draft(claim, "无效运行不能登记失败", false);
    expect(/** 不能覆盖当前原评或改写批次终态。 */ (): B2Task =>
      finishB2Run(owner, claim.task.id, claim.runId, result)).toThrow(/未覆盖/);
    expect(getB2BatchProgress(owner, { shopId, batchId })).toMatchObject({
      ready: 0, failed: 0, cancelled: change === "批次终态" ? 1 : 0,
    });
    if (change === "批次终态") expect(getB2Task(owner, claim.task.id)).toEqual(claim.task);
  },
);

it("手动批次连续三次到期后仅由队列结束，迟到的成功或失败不改变进度",
  /** 每次到期都没有活跃执行者，原批次由下一轮扫描收敛，失败后可显式重试。 */
  (): void => {
    const { batchId } = start([feedback()]);
    const query = { shopId, batchId };
    for (const attempts of [1, 2, 3]) {
      const claim = claimB2Draft();
      if (!claim) throw new Error("应当可以领取本次批量任务");
      expect(claim.task.automation).toMatchObject({ batchId, attempts });
      vi.advanceTimersByTime(B2_RUN_LEASE_MS);
      releaseB2Draft(claim, "迟到的错误", false);
      expect(/** 超过有效期的提交不能把批次标为成功。 */ (): void => {
        finishB2Run(owner, claim.task.id, claim.runId, result);
      }).toThrow(/未覆盖/);
      expect(getB2BatchProgress(owner, query)).toMatchObject({ ready: 0, failed: 0, cancelled: 0 });
    }
    expect(claimB2Draft()).toBeNull();
    const ended = getB2BatchProgress(owner, query);
    expect(ended).toMatchObject({ failed: 1, running: 0, queued: 0, ready: 0, cancelled: 0 });
    expect(ended.retryItems).toHaveLength(1);
  },
);

it("批量接口校验身份、来源、重复编号及本页上限，进度结果不可缓存", async () => {
  const path = "http://site.test/api/b2/batch";
  const cookie = "shop_manager=" + token;
  const send = (items: B2BatchItem[], origin = "http://site.test") => POST(new Request(path, {
    method: "POST", headers: { cookie, origin }, body: JSON.stringify({ shopId, action: "draft", items }),
  }));
  const item = feedback(4);
  expect((await send([item], "https://another.test")).status).toBe(403);
  expect((await send([item, item])).status).toBe(422);
  expect((await send(Array.from({ length: 21 }, () => ({ feedbackId: randomUUID() })))).status).toBe(422);
  const { batchId } = await (await send([item])).json();
  const status = await GET(new Request(path + "?shop=" + shopId + "&batch=" + batchId, { headers: { cookie } }));
  expect(status.headers.get("cache-control")).toContain("no-store");
  expect(await status.json()).toMatchObject({ progress: { total: 1, queued: 1, batchId } });
  expect((await send([item])).status).toBe(409);
});
