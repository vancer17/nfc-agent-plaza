/** 将已授权的稳定资料版本送入正在执行的原生会话；读文件不更改原件或共享范围。 */
import { extname } from "node:path/posix";
import type { WorkspaceItem, WorkspaceKind } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { nativeWorkspaceContext } from "./field-investigation";
import { hostRequest } from "./host-chat";
import { getWorkspaceAttachments, registerWorkspaceRead, searchWorkspaceForAgent } from "./workspace-store";

export async function stageWorkspaceFile(upstream:string,item:WorkspaceItem,bytes:Buffer,signal:AbortSignal):Promise<string> {
  if(!/^[\w-]{1,160}$/.test(upstream))throw new ShopError(422,"原生会话编号无效。");
  const suffix=item.kind==="note"?".md":extname(item.title).toLowerCase() || ".txt";
  const name=item.id+(/^[.][a-z0-9]{1,10}$/.test(suffix)?suffix:".bin");
  const body=new FormData();
  body.append("file",new Blob([new Uint8Array(bytes)],{type:item.mime}),name);
  const response=await hostRequest("/sessions/"+encodeURIComponent(upstream)+"/files/upload",body,
    AbortSignal.any([signal,AbortSignal.timeout(60000)]));
  const receipt=await response.json() as {path?:unknown};
  const path=receipt.path;
  if(typeof path!=="string" || !path.startsWith("uploads/"+item.id) || !/^uploads\/[\w-]+\.[a-z0-9]{1,10}$/.test(path))
    throw new ShopError(502,"原生服务未返回可读取的资料路径。");
  return path;
}
export function searchNativeWorkspace(token:string|null,query:string,kind?:WorkspaceKind) {
  const {owner,shopId,session,allowedFileIds}=nativeWorkspaceContext(token);
  return {items:searchWorkspaceForAgent(owner,shopId,session,query,kind,allowedFileIds)};
}
export async function openNativeWorkspaceFile(token:string|null,id:string,signal:AbortSignal) {
  const current=nativeWorkspaceContext(token);
  if(current.allowedFileIds && !current.allowedFileIds.includes(id))throw new ShopError(404,"该资料不在经营者指定的本轮范围内。");
  const {item,bytes}=getWorkspaceAttachments(current.owner,current.shopId,{sessionId:current.session},[id])[0];
  const path=await stageWorkspaceFile(current.upstream,item,bytes,signal);
  const after=nativeWorkspaceContext(token);
  if (after.lease!==current.lease) throw new ShopError(409,"本轮经营诊断已结束。");
  registerWorkspaceRead(current.owner,current.shopId,current.session,current.lease,item.id,path);
  return {id:item.id,title:item.title,mime:item.mime,size:item.size,version:item.version,path,
    instruction:"这是资料在当前会话产物目录中的原件。按实际需要读取工作表、文本或相关文件内容后再用于分析。"};
}
