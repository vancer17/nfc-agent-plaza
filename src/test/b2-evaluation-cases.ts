/**
 * B2 评测建单与盲评材料。合成资料分别经正式门店、反馈和回复仓储写入隔离库。
 * 盲评使用独立白名单，模型只能通过正式请求和获准工具取得业务材料。
 */
import { randomUUID } from "node:crypto";
import { EMPTY_B2_FACTS, type B2ImportRow, type B2SendMessage, type B2Task } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { B2_FEEDBACK_WINDOW } from "@/server/b2/context";
import {
  beginB2Run, createB2Task, failB2Run, importB2Reviews, patchB2Task, saveB2Preferences,
} from "@/server/b2/repository";
import { recordVisit } from "@/server/shops/activity";
import { saveShop } from "@/server/shops/store";
import { openB2Shop } from "./b2-baseline";
import type { B2ReplySample } from "../../test/fixtures/b2-reply";

/** 为合成原评按实际提交方式登记独立到访，返回反馈编号。用于比较的其他反馈默认原创。 */
export function visit(shop: ShopConfig, text: string, score: number, contentKind: B2ReplySample["contentKind"] = "original"): string {
  const id = randomUUID();
  recordVisit(shop.cards[0].cardId, id, { text, score, itemId: null, tagIds: [], contentKind });
  return id;
}

/** 从店内或平台真实入口写入原评，按系统生成的反馈编号创建可继续处理的任务。 */
export function createTask(
  owner: string, shop: ShopConfig, text: string, score: number | null, platform?: B2ImportRow["platform"],
  contentKind?: B2ReplySample["contentKind"],
): B2Task {
  const shopId = shop.merchant.id;
  let feedbackId: string;
  if (platform) {
    const imported = importB2Reviews(owner, shopId, [{ platform, text, score }]);
    if (!imported.feedbackId) throw new Error("合成平台评价未新增");
    feedbackId = imported.feedbackId;
  } else {
    if (score === null) throw new Error("合成店内反馈缺少评分");
    feedbackId = visit(shop, text, score, contentKind);
  }
  return createB2Task(owner, { shopId, mode: "feedback", feedbackId });
}

/** 独立建店并准备历史和当前事件，返回详情路由可直接受理的单个请求。 */
export function prepareTask(owner: string, sample: B2ReplySample): { taskId: string; command: B2SendMessage } {
  const { store, businessHours } = sample;
  let shop = openB2Shop(owner, store?.name);
  const shopId = shop.merchant.id;
  if (store || businessHours !== undefined) {
    const { merchant } = shop;
    shop = saveShop(owner, shopId, {
      ...shop,
      merchant: {
        ...merchant, businessHours: businessHours ?? merchant.businessHours,
        address: store?.address ?? merchant.address, description: store?.description ?? merchant.description,
      },
    });
  }
  saveB2Preferences(owner, {
    shopId, version: 0, autoDraft: false, voice: sample.voice ?? "", examples: sample.examples ?? [], contact: sample.contact ?? "",
  });
  for (const past of sample.history ?? []) {
    const prior = createTask(owner, shop, past.text, 3, past.platform);
    const saved = patchB2Task(owner, prior.id, { action: "save_draft", revision: prior.revision, draft: past.reply });
    patchB2Task(owner, prior.id, { action: "mark_replied", revision: saved.revision, draftVersion: saved.draftVersion });
  }
  for (const text of sample.related ?? []) visit(shop, text, 3);
  let task = createTask(owner, shop, sample.text, sample.score, sample.platform, sample.contentKind);
  if (sample.verifiedFacts || sample.completedActions) {
    task = patchB2Task(owner, task.id, {
      action: "save_facts", revision: task.revision,
      facts: { ...EMPTY_B2_FACTS, verifiedFacts: sample.verifiedFacts ?? "", completedActions: sample.completedActions ?? "" },
    });
  }
  if (sample.draft) task = patchB2Task(owner, task.id, { action: "save_draft", revision: task.revision, draft: sample.draft });
  const { id: taskId, revision } = task;
  if (sample.failedMessage !== undefined) {
    const pending = beginB2Run(owner, taskId, { action: "revise", revision, message: sample.failedMessage });
    if (!pending.run) throw new Error("未能建立上次请求的运行记录");
    const failed = failB2Run(owner, taskId, pending.run.id, "上次改写未能完成。");
    if (!failed.request) throw new Error("未能取得失败请求的重试凭证");
    return { taskId, command: { action: "retry", revision: failed.revision, requestId: failed.request.id } };
  }
  if (sample.shortcut) return { taskId, command: { action: "revise", revision, shortcut: sample.shortcut } };
  const command: B2SendMessage = sample.message === undefined
    ? { action: "draft", revision }
    : { action: "revise", revision, message: sample.message };
  return { taskId, command };
}

/** 评阅人可核对的原评、要求和脱敏依据。检索范围表示可供查看的记录，不代表实际调用或命中。 */
type BlindMaterial = Pick<B2ReplySample,
  "text" | "score" | "platform" | "contentKind" | "draft" | "verifiedFacts" | "completedActions" | "voice" | "examples" | "businessHours" | "store"
> & {
  message?: string;
  historicalTone?: string[];
  comparison?: { available: number; facts?: string };
};

/** 还原商家的实际要求，不显示重试轨迹、其他顾客原文、历史回复正文或评分依据。 */
export function blindMaterial(sample: B2ReplySample): BlindMaterial {
  const { text, score, platform, contentKind, draft, verifiedFacts, completedActions, voice, examples, businessHours, store } = sample;
  const historicalTone: string[] = [];
  for (const past of sample.history ?? []) {
    if (past.platform === platform && past.tone) historicalTone.push(past.tone);
  }
  const message = sample.shortcut === "shorten" ? "请缩短当前稿。" :
    sample.shortcut === "rephrase" ? "请换个说法。" : sample.failedMessage ?? sample.message;
  return {
    text, score, platform, contentKind, draft, message, verifiedFacts, completedActions, voice, examples, businessHours,
    store: store && { name: store.name, address: store.address, description: store.description },
    historicalTone: historicalTone.length ? historicalTone : undefined,
    comparison: !platform && sample.related
      ? { available: Math.min(B2_FEEDBACK_WINDOW, sample.related.length), facts: sample.relatedFacts } : undefined,
  };
}
