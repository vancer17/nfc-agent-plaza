/** 碰卡店长的金额展示与条件试算。只使用整数分，面议等非定价项目不计入已知部分。 */
import type { A5Choice, A5Estimate, A5Item, A5Price } from "./types";

/** 将整数分转为简洁的人民币展示文本。 */
export function fenText(fen: number): string {
  return `${fen / 100} 元`;
}

/** 顾客卡片和对话工具使用相同的单价表述，未公开时隐藏。 */
export function priceText(price: A5Price): string {
  switch (price.kind) {
    case "none": return "";
    case "free": return "免费";
    case "negotiable": return "面议";
    case "fixed": return `${fenText(price.fen)} / ${price.unit}`;
    case "from": return `${fenText(price.fen)}起 / ${price.unit}`;
    case "range": return `${price.fen / 100}–${fenText(price.maxFen)} / ${price.unit}`;
  }
}

/** 只试算有确定金额的项目。未知费用单列，不会和明确免费混淆。 */
export function estimate(items: A5Item[], selection: A5Choice[]): A5Estimate {
  const result: A5Estimate = { knownFen: null, pendingIds: [] };
  for (const { id, quantity } of selection) {
    const price = items.find(/** 查本次开放项目的计价条件。 */ item => item.id === id)?.price;
    if (price?.kind === "fixed" || price?.kind === "free") {
      result.knownFen = (result.knownFen ?? 0) + (price.kind === "free" ? 0 : price.fen * quantity);
    } else result.pendingIds.push(id);
  }
  return result;
}
