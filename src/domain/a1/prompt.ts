/** A1 文本和图文评价共用的任务目标。口语化指引由服务端从同版 SKILL.md 加载。 */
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

/** 对已经有说法的顾客只做润色。缺少本人感受时区分话题和事实，允许模型不出稿。 */
function writingGoal(evidence: DraftPromptEvidence): string {
  if (evidence.variation > 1) return "保留当前编辑稿的细节、语气和立场，换个口语说法。顾客删掉的内容别加回来。";
  if (evidence.customerNote?.trim() || evidence.experienceDetails?.length) {
    return "只帮我把下面这句原话顺一顺，保留里面的具体细节和转折。到最后一个意思就停，别补标签相关内容，不用再给建议。";
  }
  if (evidence.image || evidence.photoObservations?.length) {
    return "用我的口吻，写一句能直接发的到店短评。勾选的标签里有明确感受就只写这些感受，别遗漏。" +
      "只有照片和话题，就跟朋友随口分享主角最显眼的一个特点。十五个字左右，不列物品，不猜品种、感受或经历。另给几个日常实际体验的短语供选择，八字以内，兼顾好坏，不编事情。";
  }
  return "只说我选过的具体感受，不加推测。只有名称或关注话题时（如“服务”），text 留空，每个话题给一对相反的日常感受供选择，六字左右。别写具体事件、数字或名称，别根据星级替我选。";
}

/** 原图、文件名、卡号和未点选建议均不进入文字上下文。图片是本次请求清理后的单帧。 */
export function buildDraftMessages(evidence: DraftPromptEvidence): ModelMessage[] {
  const text = JSON.stringify({
    门店: evidence.shopName,
    评分: evidence.score,
    品类: evidence.categoryLabel,
    所选项目: evidence.item,
    顾客确认的照片项目名称: evidence.photoItemName,
    照片可见事实: evidence.photoObservations,
    顾客勾选的体验: evidence.selectedTags,
    任务: writingGoal(evidence),
    顾客点选的感受: evidence.experienceDetails,
    顾客自己说的: evidence.customerNote,
    当前编辑稿: evidence.variation > 1 ? evidence.previousDraft : undefined,
  });
  return [{ role: "user", content: evidence.image ? [
    { type: "file", data: evidence.image, mediaType: "image/webp" },
    { type: "text", text },
  ] : text }];
}
