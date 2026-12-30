/** 碰卡店长的金额展示与条件试算。只使用整数分，面议等非定价项目不计入已知部分。 */
import type { A5Choice, A5Estimate, A5Item } from "./types";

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
