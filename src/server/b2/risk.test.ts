// @vitest-environment node
/**
 * B2 风险与投诉边界。通过 A1 真实提交和临时 SQLite 验证入队、重点筛选及批量审核，
 * 不依赖模型供应商和工作台存量数据。
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { b2ContentRisk, b2TaskRisk, type B2ReviewInput, type B2Task } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { recordVisit } from "@/server/shops/activity";
import { openB2Shop } from "@/test/b2-baseline";
import { applyB2Batch } from "./batch";
import { b2DeliverySchema } from "./delivery";
import { claimB2Draft } from "./queue";
import {
  beginB2Run, createB2Task, finishB2Run, getB2Task, getB2Workspace, reviewB2Tasks, saveB2Preferences,
} from "./repository";

const owner = "risk-test-owner";

/** 为当前用例开通店内反馈，所有写入限定在独立门店库中。 */
async function openShop(): Promise<ShopConfig> {
  const directory = await mkdtemp(join(tmpdir(), "b2-risk-"));
  onTestFinished(
    /** 无论断言是否成功都恢复服务配置并清理本次门店库。 */
    async (): Promise<void> => {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    },
  );
  vi.stubEnv("SHOP_DATA_DIR", directory);
  return openB2Shop(owner);
}

/** 通过真实到店记录提交原评，返回可供批次操作核对的反馈编号。 */
function submit(shop: ShopConfig, text: string, score: number = 5): string {
  const id = randomUUID();
  recordVisit(shop.cards[0].cardId, id, { score, text, itemId: null, tagIds: [], contentKind: "original" });
  return id;
}

it("款项、安全与纠纷分字段归一化，承诺只检查草稿，模型标记只能增加核实要求",
  /** 覆盖全角数字、分隔空白、跨段截词及同段真实风险。 */
  (): void => {
    expect(b2ContentRisk("他说可以退 ", " 款式很受欢迎")).toBeNull();
    expect(b2ContentRisk("扣了", "２ 次光临")).toBeNull();
    expect(b2ContentRisk("扣 了 ２ 次")).toBe("payment");
    expect(b2ContentRisk("等位太久", "已经退\n款")).toBe("payment");
    expect(b2ContentRisk("面里吃 出 异物")).toBe("safety");
    expect(b2ContentRisk("汤里吃 出一块金属片")).toBe("safety");
    expect(b2ContentRisk("提醒一下", "得知您过 敏送医")).toBe("safety");
    expect(b2ContentRisk("被威 胁了")).toBe("dispute");
    expect(b2ContentRisk("排队", "店员辱 骂")).toBe("dispute");
    expect(b2ContentRisk("希望你们保证有座位")).toBeNull();
    expect(b2ContentRisk("排队", "保\t证下次有座位")).toBe("commitment");
    expect(b2ContentRisk("排队", "", true)).toBe("human_review");
    expect(b2ContentRisk("我要求退款", "", false)).toBe("payment");
  },
);

it("五星安全感不触发自动起草，实际投诉、星级范围和重点筛选分别生效",
  /** 核对默认偏好、关闭投诉和主动选中五星后的真实任务集合。 */
  async (): Promise<void> => {
    const shop = await openShop();
    const shopId = shop.merchant.id;
    const positive = "环境让我很有安全感";
    submit(shop, positive);
    submit(shop, "退款很及时，谢谢。");
    expect(claimB2Draft()).toBeNull();
    expect(getB2Workspace(owner, shopId, 1, "pending", { priority: "attention" })).toMatchObject({
      total: 1, feedbacks: [{ text: "退款很及时，谢谢。" }], tasks: [],
    });

    const danger = submit(shop, "楼梯扶手松动，有安全隐患。");
    expect(claimB2Draft()?.task.review.id).toBe(danger);
    const options = { shopId, voice: "", examples: [], autoComplaints: false };
    const changed = saveB2Preferences(owner, { ...options, version: 0, autoScores: [1] });
    submit(shop, "建议改善等位体验。");
    submit(shop, "普通反馈", 2);
    expect(claimB2Draft()).toBeNull();
    expect(getB2Workspace(owner, shopId, 1, "pending", { priority: "attention" }).total).toBe(4);
    saveB2Preferences(owner, { ...options, version: changed.version, autoScores: [5] });
    const selected = submit(shop, positive);
    expect(claimB2Draft()?.task.review.id).toBe(selected);
  },
);

it("重点筛选与批量资格复核使用同一核实依据，普通跨字段稿可采用",
  /** 先确认未建任务的敏感原评也要单独核实，再验证已审校的承诺稿使整批回滚。 */
  async (): Promise<void> => {
    const shop = await openShop();
    const shopId = shop.merchant.id;
    saveB2Preferences(owner, { shopId, version: 0, voice: "", examples: [], autoDraft: false });
    const sensitive = submit(shop, "吃出异物");
    expect(/** 未建任务也需在事务内复核原评。 */ (): void => {
      applyB2Batch(owner, { shopId, action: "skip", scope: "single", items: [{ feedbackId: sensitive }] });
    }).toThrow(/单独处理/);

    /** 两份稿件都通过审校，隔离验证本地原评与正文的风险信号。 */
    function reviewed(text: string, draft: string): B2Task {
      const task = createB2Task(owner, { shopId, mode: "feedback", feedbackId: submit(shop, text) });
      const running = beginB2Run(owner, task.id, { revision: task.revision, action: "draft" });
      if (!running.run) throw new Error("未取得起草凭证。");
      const result = b2DeliverySchema.parse({ canDeliver: true, needsHuman: false, draft });
      return finishB2Run(owner, task.id, running.run.id, result);
    }
    const risky = reviewed("座位少", "我们保 证下次一定有位置。");
    const normal = reviewed("很好吃", "出餐速度我们还会继续改进。");
    expect(b2TaskRisk(risky)).toBe("commitment");
    const attention = getB2Workspace(owner, shopId, 1, "pending", { priority: "attention" });
    expect(attention).toMatchObject({ total: 2, tasks: [{ id: risky.id }] });
    expect(getB2Workspace(owner, shopId).tasks).toMatchObject([{ id: risky.id }, { id: normal.id }]);

    /** 批量审核必须核对商家勾选时看到的任务和正文版本。 */
    function adopt(tasks: B2Task[]): B2Task[] {
      const items = tasks.map(
        /** 每条只提交身份及版本，不由客户端指定审核资格。 */
        ({ id, revision, draftVersion }: B2Task): B2ReviewInput["items"][number] => ({ id, revision, draftVersion }),
      );
      return reviewB2Tasks(owner, { shopId, scope: "batch", action: "adopt", items });
    }
    expect(/** 第二项受限时，首项不能留下采用决定。 */ (): B2Task[] => adopt([normal, risky])).toThrow(/单独核实/);
    expect(getB2Task(owner, normal.id).decision).toBeNull();
    expect(adopt([normal])[0].decision?.kind).toBe("adopt");
  },
);
