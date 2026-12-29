/** B1 经营依据的读取和独立保存。只核算门店已授权的结构化数据，不发起模型对话。 */
import type { ShopConfig } from "@/domain/shops";
import type { B1Input, B1Period, B1View } from "@/domain/b1/diagnosis";
import { readB1Evidence } from "./evidence";
import { analyzeB1Rows } from "./ava";
import { readB1Inputs, readChatMeasures, listB1Windows, saveB1Input } from "./private-inputs";

/** 按经营者选择的时间窗读取，保存请求只更新本次提交的资料类型。 */
export async function readShopEvidence(shop: ShopConfig, period: B1Period, asOf: Date, input?: B1Input): Promise<B1View> {
  const evidence = readB1Evidence(shop, period, asOf);
  const inputs = readB1Inputs(evidence);
  if (input) {
    const saved = saveB1Input(evidence, input);
    if (saved.kind === "location") inputs.location = saved;
    else inputs[saved.kind] = saved;
  }
  const tables: B1View["tables"] = { staffing: [], cash: [] };
  for (const kind of ["staffing", "cash"] as const) {
    const values = inputs[kind];
    if (!values) continue;
    try {
      tables[kind] = await analyzeB1Rows(kind, values.previous, values.current);
    } catch (error) {
      // 工作台会将有原始输入但无结果的表标为计算未完成，其他依据仍可继续查看。
      console.warn("[B1] table calculation", kind, error instanceof Error ? error.name : "unknown");
    }
  }
  return { evidence, inputs, tables, chatMeasures: readChatMeasures(evidence), savedWindows: listB1Windows(shop.merchant.id) };
}
