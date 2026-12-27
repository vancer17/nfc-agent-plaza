/** A1 模型的顾客材料。写作规则由服务端从同版 SKILL.md 加载。 */
import type { ModelMessage } from "ai";

export interface DraftPromptEvidence {
  score: number;
  categoryLabel: string;
  item: { id: string; label: string } | null;
  selectedTags: { id: string; label: string }[];
  customerNote?: string;
  previousDraft?: string;
  variation: number;
}

/** 每次只传当次素材，换稿时附上顾客正在编辑的完整内容。 */
export function buildDraftMessages(evidence: DraftPromptEvidence): ModelMessage[] {
  return [{
    role: "user",
    content: JSON.stringify({
      任务: evidence.variation > 1 ? "换一种写法" : "整理一段发给门店的反馈",
      评分: evidence.score,
      品类: evidence.categoryLabel,
      所选项目: evidence.item,
      顾客勾选的体验: evidence.selectedTags,
      顾客自己说的: evidence.customerNote,
      当前编辑稿: evidence.variation > 1 ? evidence.previousDraft : undefined,
    }),
  }];
}
