/** 单店诊断入口。先验证门店归属，再读取或修订当前周期的私有资料，AVA 重算后交给模型。 */
import type { ShopConfig } from "@/domain/shops";
import type { B1Period, B1Request, B1View } from "@/domain/b1/diagnosis";
import { ShopError } from "@/server/shops/http";
import { readB1Evidence } from "./evidence";
import { analyzeB1Rows } from "./ava";
import { readB1Inputs, readB1Question, readChatMeasures, listB1Windows, saveB1Input } from "./private-inputs";
import { generateB1Answer } from "./generate";

export async function diagnoseShop(shop: ShopConfig, period: B1Period, asOf: Date, req?: B1Request, mode: "diagnose" | "save" = "diagnose"): Promise<B1View> {
  const evidence = readB1Evidence(shop, period, asOf);
  const pending = req?.callId ? readB1Question(evidence, req.callId) : undefined;
  if (pending && (!req || req.goal !== pending.topic || (!req.skip && req.input?.kind !== pending.topic))) {
    throw new ShopError(422,"请按当前追问提交对应资料，或选择跳过。");
  }
  const inputs = readB1Inputs(evidence);
  if (req?.input) {
    const saved = saveB1Input(evidence, req.input);
    if (saved.kind === "location") inputs.location = saved;
    else inputs[saved.kind] = saved;
  }
  const tables: B1View["tables"] = {staffing:[],cash:[]};
  const view: B1View = { evidence,inputs,tables,answer:null,chatMeasures:readChatMeasures(evidence),savedWindows:listB1Windows(shop.merchant.id) };
  // 私有输入已保存。分析服务故障不得包装为诊断成功，也不应丢失原表。
  try {
    for (const kind of ["staffing","cash"] as const) {
      const input = inputs[kind];
      if (input) tables[kind] = await analyzeB1Rows(kind, input.previous, input.current);
    }
  } catch {
    view.answer = {kind:"error",text:"报表暂未完成计算。已保存经营资料，刷新后可重新计算。"};
    return view;
  }
  if (req && mode === "diagnose") view.answer = await generateB1Answer(view, req, pending);
  return view;
}
