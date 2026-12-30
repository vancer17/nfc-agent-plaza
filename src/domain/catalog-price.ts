/** 门店项目对外报价。门店编辑、顾客展示与店长试算共用整数分和计价单位。 */
import { z } from "zod";

const amount = z.number().int().positive().max(100_000_000);
const unit = z.string().trim().min(1).max(16);

/** 只有确定收费依据的报价才包含金额，免费与未标价分别建模。 */
export const catalogPriceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("free") }).strict(),
  z.object({ kind: z.literal("negotiable") }).strict(),
  z.object({ kind: z.literal("fixed"), fen: amount, unit }).strict(),
  z.object({ kind: z.literal("from"), fen: amount, unit }).strict(),
  z.object({ kind: z.literal("range"), fen: amount, maxFen: amount, unit }).strict(),
]).refine(
  /** 区间的下限不得高于上限。 */
  (price): boolean => price.kind !== "range" || price.maxFen >= price.fen, "请检查价格范围。",
);

/** 商家确认的对外报价，缺省报价按未标价处理。 */
export type CatalogPrice = z.infer<typeof catalogPriceSchema>;

/** 将整数分转为简洁的人民币展示文本。 */
export function fenText(fen: number): string {
  return `${fen / 100} 元`;
}

/** 项目列表、顾客卡片和对话工具共用单价表述，未标价时隐藏。 */
export function priceText(price: CatalogPrice): string {
  switch (price.kind) {
    case "none": return "";
    case "free": return "免费";
    case "negotiable": return "面议";
    case "fixed": return `${fenText(price.fen)} / ${price.unit}`;
    case "from": return `${fenText(price.fen)}起 / ${price.unit}`;
    case "range": return `${price.fen / 100}–${fenText(price.maxFen)} / ${price.unit}`;
  }
}
