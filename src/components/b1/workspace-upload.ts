"use client";

import {workspaceFileLimit,workspaceMimes,type WorkspaceItem,type WorkspaceScope} from "@/domain/b1/workspace";
import {toFileRef,type FileRef,type SpaceLocation} from "./space-context";

export const acceptedFiles=Object.keys(workspaceMimes).join(",");

export function uploadProblem(file:File):string {
  if(!file.size||file.size>workspaceFileLimit)return "请选择非空且不超过 16 MiB 的文件。";
  const dot=file.name.lastIndexOf(".");
  if(dot<0||!workspaceMimes[file.name.slice(dot).toLowerCase()])return "不支持此类型，可上传图片、表格、文档或文本。";
  return "";
}

export async function uploadWorkspaceFile(base:string,location:SpaceLocation,file:File,requestId:string,
  scope:WorkspaceScope="session",signal?:AbortSignal):Promise<FileRef> {
  const problem=uploadProblem(file);
  if(problem)throw new Error(problem);
  const form=new FormData();
  form.set("file",file,file.name);
  form.set("requestId",requestId);
  form.set("scope",scope);
  if(location.sessionId)form.set("sessionId",location.sessionId);
  else if(location.draftId)form.set("draftId",location.draftId);
  const response=await fetch(base,{method:"POST",body:form,signal,cache:"no-store"});
  const result=await response.json().catch(()=>null) as {item?:WorkspaceItem;error?:string}|null;
  if(!response.ok||!result?.item?.id)throw new Error(result?.error||"上传未完成，请重试。");
  return toFileRef(result.item);
}
