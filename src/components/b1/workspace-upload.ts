/** B1 文件上传，区分草稿选入、会话内保留和门店共享。 */
"use client";

import {workspaceFileLimit,workspaceMimes,type WorkspaceItem,type WorkspaceScope} from "@/domain/b1/workspace";
import {retainDraft,toFileRef,type FileRef,type SpaceLocation} from "./space-context";

export const acceptedFiles=Object.keys(workspaceMimes).join(",");

/** 客户端提前提示超出资料契约的选择，最终由服务端核对原件。 */
export function uploadProblem(file:File):string {
  if(!file.size||file.size>workspaceFileLimit)return "请选择非空且不超过 16 MiB 的文件。";
  const dot=file.name.lastIndexOf(".");
  if(dot<0||!workspaceMimes[file.name.slice(dot).toLowerCase()])return "不支持此类型，可上传图片、表格、文档或文本。";
  return "";
}

/** 按当前入口绑定上传范围，重试同一文件只使用原请求编号。 */
export async function uploadWorkspaceFile(base:string,location:SpaceLocation,file:File,requestId:string,
  scope:WorkspaceScope="session",signal?:AbortSignal,intent:"draft"|"retain"="draft"):Promise<FileRef> {
  const problem=uploadProblem(file);
  if(problem)throw new Error(problem);
  const form=new FormData();
  form.set("file",file,file.name);
  form.set("requestId",requestId);
  form.set("scope",scope);
  const retain = scope === "session" && intent === "retain" && !location.sessionId;
  if (scope === "session") {
    if (location.sessionId) form.set("sessionId", location.sessionId);
    if (intent === "draft" || !location.sessionId) {
      if (!location.draftId) throw new Error("文件草稿已失效，请移除后重新选择。");
      form.set("draftId", location.draftId);
      if (retain) form.set("retain", "1");
    }
  }
  const deadline = AbortSignal.timeout(90_000);
  const response=await fetch(base,{method:"POST",body:form,signal: signal ? AbortSignal.any([signal, deadline]) : deadline,cache:"no-store"});
  const result: {item?:WorkspaceItem;error?:string}|null = await response.json().catch(
    /** 非 JSON 响应不能确认已保存，保留请求编号供重试。 */
    (): null => null,
  );
  if(!response.ok||!result?.item?.id)throw new Error(result?.error||"上传未完成，请重试。");
  if (retain && location.draftId) retainDraft(location.draftId);
  return toFileRef(result.item);
}
