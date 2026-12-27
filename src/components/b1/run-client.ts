/** 按请求键受理诊断，按持久化事件序号接续同一次运行。 */
import {chatRequest} from "./diagnosis-scope";
import {readDiagnosisEvents, type DiagnosisEvent} from "./chat-stream";

export interface ClientRun {
  runId:string; sessionId:string; requestId:string;
  status:"accepted"|"running"|"stopping"|"done"|"waiting"|"failed"|"stopped";
  question:string; attachmentsOnly?:boolean; workspaceFileIds?:string[]; createdAt?:string; turnId?:string;
}
export interface Submission {
  requestId:string; payload:string; hasFile:boolean; runId?:string; sessionId?:string;
}
export function submissionKey(shop:string,scope:string) {return "b1:run:v1:"+shop+":"+scope;}
export function getSubmission(key:string):Submission|undefined {
  try {const v=JSON.parse(sessionStorage.getItem(key)??"null");if(v?.requestId&&typeof v.payload==="string")return v;}catch{}
}
export function putSubmission(key:string,value:Submission|null) {
  try {if(value)sessionStorage.setItem(key,JSON.stringify(value));else sessionStorage.removeItem(key);}catch{}
}

class RequestError extends Error {
  constructor(public status:number,message:string){super(message);}
}
/** 受理回执与查询都不可用时，需保留原提交编号继续核对。 */
export class PendingReceipt extends Error {
  constructor(){super("连接暂时中断，尚未确认问题是否已受理。");}
}
function bounded(signal:AbortSignal,ms=20000){return AbortSignal.any([signal,AbortSignal.timeout(ms)]);}
async function verify(res:Response) {
  if(res.ok)return res;
  const msg=await res.json().catch(()=>({})) as {error?:string};
  throw new RequestError(res.status,msg.error||"暂时无法读取这次诊断。");
}
function permanent(error:unknown) {
  return error instanceof RequestError && error.status<500 && error.status!==408 && error.status!==429;
}
function pause(signal:AbortSignal,ms:number){
  signal.throwIfAborted();
  return new Promise<void>((resolve,reject)=>{
    const finish=()=>{clearTimeout(timer);signal.removeEventListener("abort",abort);resolve();};
    const abort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(finish,ms);
    signal.addEventListener("abort",abort,{once:true});
  });
}
export async function findRun(base:string,key:"sessionId"|"requestId",id:string,signal:AbortSignal):Promise<ClientRun|null>{
  const res=await fetch(chatRequest(base,{[key]:id}),{cache:"no-store",signal:bounded(signal)});
  if(res.status===404)return null;
  const value=await (await verify(res)).json();return value.run??null;
}
export async function acceptRun(base:string,pending:Submission,file:File|undefined,signal:AbortSignal,
  notice:(text:string)=>void,restore=false):Promise<ClientRun> {
  let backoff=400,lookup=restore,attempts=0;
  let rejected=false;
  while(true){
    signal.throwIfAborted();
    try {
      if(lookup){
        const saved=await findRun(base,"requestId",pending.requestId,signal);
        if(saved)return saved;
        if(pending.runId)throw new RequestError(404,"这轮诊断已不可用，可打开会话记录核对。");
        // 服务明确拒绝并确认没有落库后，恢复编辑，避免在服务不可用时循环提交。
        if(rejected)break;
        if(pending.hasFile&&!file)throw new RequestError(422,"原照片尚未受理，请重新选择后发送。");
      }
      lookup=false;
      let body:BodyInit=pending.payload;
      const headers:Record<string,string>={"X-B1-Request-Id":pending.requestId};
      if(file){const form=new FormData();form.set("payload",pending.payload);form.set("file",file,file.name);body=form;}
      else headers["Content-Type"]="application/json";
      const res=await fetch(base,{method:"POST",headers,body,signal:bounded(signal,file?60000:20000),cache:"no-store"});
      const json=await (await verify(res)).json();
      const run=json.run??json;
      if(!run.runId||!run.sessionId)throw new RequestError(502,"服务未返回本轮诊断编号。");
      return run;
    }catch(error){
      if(signal.aborted||permanent(error))throw error;
      if(!lookup && error instanceof RequestError)rejected=true;
      if(++attempts>=4)throw new PendingReceipt();
      lookup=true;notice("连接暂时中断，正在确认问题是否已受理…");
      await pause(signal,backoff);backoff=Math.min(backoff*2,8000);
    }
  }
  throw new RequestError(503,"诊断服务暂时不可用，请稍后重试。");
}
export async function watchRun(base:string,run:ClientRun,signal:AbortSignal,
  apply:(event:DiagnosisEvent)=>void,notice:(text:string)=>void) {
  let cursor=0,backoff=400;
  for(;;){
    signal.throwIfAborted();
    try{
      const headersDeadline=new AbortController();
      const timer=setTimeout(()=>headersDeadline.abort(),20000);
      const resp=await fetch(chatRequest(base,{after:String(cursor)},"/"+encodeURIComponent(run.runId)+"/events"),
        {cache:"no-store",signal:AbortSignal.any([signal,headersDeadline.signal])}).finally(()=>clearTimeout(timer));
      await verify(resp);
      notice("");
      for await(const event of readDiagnosisEvents(resp)){
        signal.throwIfAborted();
        if(event.sequence!==undefined && event.sequence<=cursor)continue;
        apply(event);
        if(event.sequence!==undefined)cursor=event.sequence;
        backoff=400;
        if(["done","error","clarification"].includes(event.type))return;
      }
    }catch(err){if(signal.aborted||permanent(err))throw err;}
    notice("连接暂时中断，正在接回原诊断…");
    await pause(signal,backoff);backoff=Math.min(backoff*2,8000);
  }
}
export async function requestRunStop(base:string,id:string){
  await verify(await fetch(chatRequest(base,{},"/"+encodeURIComponent(id)),{method:"DELETE",cache:"no-store",signal:AbortSignal.timeout(15000)}));
}
