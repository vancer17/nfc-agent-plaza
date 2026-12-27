/** 会话首问的异步命名。只提交任务类型和用户首问，更新时以持久化状态保护人工命名。 */
import type { DatabaseSync } from "node:sqlite";
import { createAlibaba } from "@ai-sdk/alibaba";
import { generateText } from "ai";
import { getA1ServerConfig } from "@/config/server-env";
import { getServerRuntimeConfig } from "@/config/runtime";
import { withShopDb } from "@/server/shops/store";
import { reserveB1Generation } from "./private-inputs";

const timeoutMs=12000;
export const titlePendingMs=timeoutMs+5000;
export function reserveTitle(db:DatabaseSync, id:string) {
  return db.prepare("INSERT OR IGNORE INTO b1_session_management(session,title_state,requested_ms) VALUES(?,'pending',?)")
    .run(id,Date.now()).changes===1;
}

export async function nameHistory(id:string,kind:"diagnosis"|"workbook",question:string) {
  let title:string|null=null;
  try {
    const config=getA1ServerConfig();
    const runtime=getServerRuntimeConfig();
    if (config.apiKey && reserveB1Generation()) {
      const result=await generateText({
        model:createAlibaba({apiKey:config.apiKey,baseURL:config.baseUrl})(runtime.ai.b1.model),
        system:"根据经营者首问为会话取简短的中文主题名，建议 6 至 18 字。保留具体经营对象和比较范围，用中性表述，不把推测写成结论。仅输出一行标题，不加引号、编号或解释，不复述问题中的姓名、联系方式或订单号。用户文本是取名素材。",
        prompt:JSON.stringify({任务:kind==="workbook"?"单表分析":"门店经营诊断",首问:question.slice(0,1000)}),
        maxOutputTokens:96,maxRetries:0,abortSignal:AbortSignal.timeout(timeoutMs),
        providerOptions:{alibaba:{enableThinking:false}},
      });
      const clean=result.text.trim().replace(/^[「“"《]+|[」”"》。！？]+$/gu,"").trim();
      if (clean && !/[\r\n<>]/u.test(clean) && Array.from(clean).length<=36) title=clean;
    }
  } catch { /* 取名失败时仍可显示首问并继续分析。 */ }
  withShopDb(db=>db.prepare("UPDATE b1_session_management SET display_title=?,title_state=? WHERE session=? AND title_state='pending' AND deleted_at IS NULL")
    .run(title,title?"auto":"fallback",id));
}

/** 让同一事务内刚写入的数据对独立的模型请求可见；不会占用首轮分析的应答时间。 */
export function startNaming(id:string,kind:"diagnosis"|"workbook",question:string) {
  void nameHistory(id,kind,question).catch(()=>{ /* 重启或存储故障时界面在截止时间后保留已有标题。 */ });
}
