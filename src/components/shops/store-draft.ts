/** 门店草稿仅供当前经营者在本标签页恢复。允许未填完的输入，应用和保存时仍须通过业务校验。 */
import { z } from "zod";
import { memberPreferenceSchema, shopConfigSchema, type ShopConfig } from "@/domain/shops";

const fields = shopConfigSchema.shape;
const preference = memberPreferenceSchema.shape;
// 兼容旧编辑器一边输入一边保存的草稿。保留对象结构、ID 和门店归属校验。
const draftSchema = z.object({
  uploading: z.boolean(),
  shop: shopConfigSchema.extend({
    merchant: fields.merchant.extend({
      name: z.string(), address: z.string(), businessHours: z.string(), description: z.string(),
      reviewTargets: fields.merchant.shape.reviewTargets.element.extend({
        displayName: z.string(), webUrl: z.string(), appUrl: z.string().optional(),
      }).array(),
    }),
    memberPreference: z.object({
      question: z.string(),
      options: preference.options.element.extend({ label: z.string() }).array(),
    }).strict().nullish(),
    items: fields.items.element.extend({ name: z.string(), description: z.string() }).array(),
    cards: fields.cards.element.extend({ pointLabel: z.string() }).array(),
    facts: fields.facts.element.extend({ dimension: z.string(), label: z.string() }).array(),
  }),
});

/** 不保存尚未上传的文件本体。 */
export type StoreDraft = { shop: ShopConfig; uploading: boolean };

/** 只比较被替换的配置分支，允许还原输入或还原开关后自动回到已保存状态。 */
export function hasStoreChanges(current: ShopConfig, saved: ShopConfig): boolean {
  if (current === saved) return false;
  for (const key of Object.keys({ ...saved, ...current }) as (keyof ShopConfig)[]) {
    if (current[key] === saved[key]) continue;
    if (key === "enabledApps") {
      if (current.enabledApps.length !== saved.enabledApps.length) return true;
      for (const app of current.enabledApps) if (!saved.enabledApps.includes(app)) return true;
    } else if (JSON.stringify(current[key]) !== JSON.stringify(saved[key])) return true;
  }
  return false;
}

// 隐私模式或存储空间不足时，站内前进、后退仍可恢复本页正在编辑的表单。
const memory = new Map<string, StoreDraft>();

/** 优先暂存于当前标签，存储空间不足时退回内存。 */
export function keepDraft(key: string, draft: StoreDraft): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(draft));
    memory.delete(key);
  } catch {
    memory.set(key, draft);
  }
}

/** 保存成功、取消编辑或确认离开后，丢弃当前门店的暂存记录。 */
export function clearDraft(key: string): void {
  memory.delete(key);
  try { sessionStorage.removeItem(key); } catch { /* 标签页存储被禁用。 */ }
}

/** 仅在服务端已确认门店归属后读取。旧版本只能供商家核对。 */
export function readDraft(key: string, saved: ShopConfig): StoreDraft | null {
  try {
    const value: unknown = memory.get(key) ?? JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!value) return null;
    const result = draftSchema.safeParse(value);
    if (result.success) {
      const { shop, uploading } = result.data;
      if (shop.merchant.id === saved.merchant.id && shop.merchant.category === saved.merchant.category &&
          shop.version <= saved.version) return { shop, uploading };
    }
  } catch { /* 损坏的本地数据不影响读取已保存配置。 */ }
  clearDraft(key);
  return null;
}
