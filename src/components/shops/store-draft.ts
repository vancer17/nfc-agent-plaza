/** 门店编辑草稿仅供当前标签页恢复。发布校验仍由原保存流程和服务端负责。 */
import { z } from "zod";
import { shopConfigSchema, type ShopConfig } from "@/domain/shops";

const fields = shopConfigSchema.shape;
// 新增项目、点位或评价选项时，必填字段可能尚未填完。
const draftSchema = z.object({
  uploading: z.boolean(),
  shop: shopConfigSchema.extend({
    merchant: fields.merchant.extend({
      name: z.string(),
      reviewTargets: fields.merchant.shape.reviewTargets.element.extend({ webUrl: z.string() }).array(),
    }),
    items: fields.items.element.extend({ name: z.string() }).array(),
    cards: fields.cards.element.extend({ pointLabel: z.string() }).array(),
    facts: fields.facts.element.extend({ dimension: z.string(), label: z.string() }).array(),
  }),
});

export type StoreDraft = { shop: ShopConfig; uploading: boolean };

// 隐私模式或存储空间不足时，站内前进、后退仍可恢复本页正在编辑的表单。
const memory = new Map<string, StoreDraft>();

export function keepDraft(key: string, draft: StoreDraft) {
  try {
    sessionStorage.setItem(key, JSON.stringify(draft));
    memory.delete(key);
  } catch {
    memory.set(key, draft);
  }
}

export function clearDraft(key: string) {
  memory.delete(key);
  try { sessionStorage.removeItem(key); } catch { /* 标签页存储被禁用。 */ }
}

/** 仅在服务端已确认门店归属后读取。旧版本只能供商家核对。 */
export function readDraft(key: string, saved: ShopConfig): StoreDraft | null {
  try {
    const draft = memory.get(key) ?? JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!draft) return null;
    if (draftSchema.safeParse(draft).success && draft.shop.merchant.id === saved.merchant.id &&
        draft.shop.merchant.category === saved.merchant.category && draft.shop.version <= saved.version) {
      // 使用原始输入，保留用户尚未提交的首尾空格。
      return draft;
    }
  } catch { /* 损坏的本地数据不影响读取已保存配置。 */ }
  clearDraft(key);
  return null;
}
