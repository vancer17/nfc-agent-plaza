/** A1 文本和图文评价共用的素材。写作指引由服务端按本次请求加载。 */
import type { ModelMessage } from "ai";

export interface DraftPromptEvidence {
  score: number;
  shopName?: string;
  categoryLabel: string;
  item: { id: string; label: string } | null;
  selectedTags: { id: string; label: string }[];
  customerNote?: string;
  photoItemName?: string;
  photoObservations?: string[];
  experienceDetails?: string[];
  previousDraft?: string;
  variation: number;
  image?: Uint8Array;
}

/** 原图、文件名、卡号和未点选建议均不进入文字上下文。图片是本次请求清理后的单帧。 */
export function buildDraftMessages(evidence: DraftPromptEvidence): ModelMessage[] {
  // 确认感受后，话题已完成引导作用，避免模型替未选择的方面补写评价。
  const background = evidence.experienceDetails?.length ? undefined : {
    门店: evidence.shopName,
    品类: evidence.categoryLabel,
    顾客勾选的体验: evidence.selectedTags,
  };
  const text = JSON.stringify({
    ...background,
    评分: evidence.score,
    所选项目: evidence.item,
    顾客确认的照片项目名称: evidence.photoItemName,
    照片可见事实: evidence.photoObservations,
    版次: evidence.variation,
    换一版: evidence.variation > 1 || undefined,
    顾客点选的感受: evidence.experienceDetails,
    顾客自己说的: evidence.customerNote,
    当前编辑稿: evidence.previousDraft,
  });
  return [{ role: "user", content: evidence.image ? [
    { type: "file", data: evidence.image, mediaType: "image/webp" },
    { type: "text", text },
  ] : text }];
}
