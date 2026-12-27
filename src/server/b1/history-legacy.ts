/** 按已授权的原生会话回读旧版本缺少的商户视图；原始模型输入及内部动作不可直接返回。 */
import { z } from "zod";
import type { HistoryExchange,HistoryStatus,ProgressEntry } from "@/domain/b1/history";
import { hostRequest } from "./host-chat";
import { HostChatProjection,hostEvents,type PendingClarification } from "./host-chat-events";
import { historyTitle } from "./host-chat-store";

const nativeId=z.string().regex(/^[\w-]{1,160}$/);
const chatSchema=z.object({
  id:nativeId,session_id:nativeId,sequence:z.number().int(),status:z.string(),user_input:z.string(),
  started_at:z.string().nullable(),completed_at:z.string().nullable(),active_duration_ms:z.number().nullable().optional(),
});
const snapshot=z.object({session:z.object({id:nativeId,datasource_id:z.string().nullable()}),chats:z.array(chatSchema),has_more:z.boolean()});
type NativeChat=z.infer<typeof chatSchema>;

function visibleQuestion(input:string) {
  const marker="\n经营者的问题：\n";
  // 门店名等旧输入可能含相同字样，始终从后面取可信分隔符，避免暴露拼接说明。
  const at=input.lastIndexOf(marker);
  return input.startsWith("门店经营诊断，店名：") && at>=0 ? input.slice(at+marker.length).trim().slice(0,4000) : "";
}
/** 旧会话的第一次商户问题。读取一个已授权快照，无需下载事件或执行 Agent。 */
export async function legacyHeader(upstream:string,datasource:string,signal:AbortSignal) {
  const response=await hostRequest("/sessions/"+encodeURIComponent(upstream)+"/snapshot?limit=1&before_sequence=2",undefined,signal);
  const header=z.object({session:z.object({id:nativeId,datasource_id:z.string().nullable(),updated_at:z.string()}),chats:z.array(chatSchema)})
    .parse(await response.json());
  if (header.session.id!==upstream || header.session.datasource_id!==datasource) return;
  const first=header.chats.find(c=>c.session_id===upstream && c.sequence===1);
  const question=first && visibleQuestion(first.user_input);
  if (!question) return;
  return {title:historyTitle(question),updatedAt:new Date(header.session.updated_at).toISOString()};
}
function pauseOn(turn:HistoryExchange,clarification:PendingClarification) {
  turn.answer=clarification.title;
  turn.clarification={id:clarification.id,questions:clarification.questions.map(q=>q.question),
    choices:clarification.questions.map(q=>q.choices),multiSelect:clarification.questions.map(q=>!!q.multiSelect),expiresAt:clarification.expiresAt};
}

export async function readLegacyTurns(upstream:string,datasource:string,active:string,pending:PendingClarification|null,
  firstModern:{native:string;reply_to:string|null}|undefined,requestSignal:AbortSignal) {
  const all:NativeChat[]=[];
  const turns:HistoryExchange[]=[];
  let title="",updatedAt="",status:HistoryStatus|undefined;
  let notice="此会话始于旧版，部分过程与当时的补充答复可能未保留。";
  const signal=AbortSignal.any([requestSignal,AbortSignal.timeout(12000)]);
  try {
    let before:number|undefined;
    for (;;) {
      const query=new URLSearchParams({limit:"25"});
      if (before!==undefined) query.set("before_sequence",String(before));
      const result=await hostRequest("/sessions/"+encodeURIComponent(upstream)+"/snapshot?"+query,undefined,signal);
      const data=snapshot.parse(await result.json());
      if (data.session.id!==upstream || data.session.datasource_id!==datasource) throw Error("scope mismatch");
      all.push(...data.chats.filter(c=>c.session_id===upstream));
      if (!data.has_more || !data.chats.length) break;
      const next=Math.min(...data.chats.map(c=>c.sequence));
      if (next<=1 || (before!==undefined && next>=before)) break;
      before=next;
    }
    all.sort((a,b)=>a.sequence-b.sequence);
    const modernIndex=firstModern ? all.findIndex(c=>c.id===firstModern.native) : -1;
    // 首条新版记录若是对旧追问的回复，保留此前的原问题，再接上新版补充与结论。
    const old=modernIndex<0 ? all : all.slice(0,modernIndex+(firstModern?.reply_to ? 1 : 0));
    title=old.length && visibleQuestion(old[0].user_input) ? historyTitle(visibleQuestion(old[0].user_input)) : "";
    const last=old.at(-1);
    if (last) {
      updatedAt=last.completed_at||last.started_at||"";
      status=last.status==="completed" ? "done" : ["failed","canceled","cancelled"].includes(last.status) ? "interrupted" : undefined;
    }
    for (const chat of old) {
      const turn:HistoryExchange={question:visibleQuestion(chat.user_input),answer:"",progress:[]};
      turns.push(turn);
      if (chat.active_duration_ms!=null) turn.elapsedMs=chat.active_duration_ms;
      if (chat.id===active && pending) { pauseOn(turn,pending); continue; }
      if (chat.status==="running") continue;
      const toClarification=firstModern?.native===chat.id ? firstModern.reply_to : null;
      if (chat.status==="completed" && !toClarification) turn.turnId=chat.id;
      const response=await hostRequest("/sessions/"+encodeURIComponent(upstream)+"/chats/"+encodeURIComponent(chat.id)+"/events?after_sequence_number=-1",undefined,signal);
      const projection=new HostChatProjection(event=>{
        if (event.type==="done") turn.answer=event.text;
        if (event.type==="error") turn.error=event.text;
        if (event.type==="progress" && event.text) {
          const entry:ProgressEntry={kind:event.kind??"stage",text:event.text,...(event.tool?{tool:event.tool}:{})};
          const previous=turn.progress.at(-1), previousText=typeof previous==="string"?previous:previous?.text;
          if (entry.kind==="tool" || previousText!==entry.text) turn.progress.push(entry);
        }
      });
      for await (const event of hostEvents(response)) {
        const state=projection.accept(event);
        if (state==="done") break;
        if (state && state.id===toClarification) { pauseOn(turn,state); break; }
      }
      if (!turn.answer && !turn.error) turn.error="旧版未留存这次回答的可展示正文。";
    }
  } catch {
    notice="旧版记录只能部分恢复，已保留可核实的内容。";
  }
  return {turns,title,updatedAt,status,notice};
}
