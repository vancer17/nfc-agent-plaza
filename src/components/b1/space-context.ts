/** 经营诊断资料面板与输入框共享的文件引用及作用域。 */
"use client";

import {createContext,useRef} from "react";
import type {FieldEvidence} from "@/domain/b1/history";

/** 确定版本的文件引用，预览信息不参与提交授权。 */
export interface FileRef {id:string;title:string;mime?:string;url?:string;version?:number}
/** 仅把资料面板允许预览的字段带入输入框。 */
export function toFileRef(item:FileRef):FileRef {
  const {id,title,mime,url,version}=item;
  return {id,title,...(mime?{mime}:{}),...(url?{url}:{}),...(version?{version}:{})};
}
/** 会话控制可读取的已存资料，草稿只标识本次准备提交的文件。 */
export interface SpaceLocation {sessionId?:string;draftId?:string}
/** 浏览或选择资料时的当前上下文，不包含任何写入授权。 */
export interface SpaceRequest extends SpaceLocation {
  mode:"browse"|"pick"|"sources"|"note";
  turnId?:string;
  question?:string;
  fieldEvidence?:FieldEvidence[];
  selected?:FileRef[];
  onChoose?:(items:FileRef[])=>void;
}
/** 工作台提供资料面板，输入框只接收当前草稿绑定的资料引用。 */
export interface SpaceActions {
  /** 触屏及窄窗口把本机上传和最近资料合并到文件页。 */
  compact?: boolean;
  open:(request:SpaceRequest)=>void;
  register:(receive:(items:FileRef[])=>void)=>()=>void;
}
/** 单店资料入口，跨店不装配该能力。 */
export const SpaceContext=createContext<SpaceActions|null>(null);

/** HTTP 局域网地址也可使用 Web Crypto 随机字节。 */
export function requestUuid():string {
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
  const hex=Array.from(bytes,x=>x.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

/** 每个工作台共享一个文件草稿，只有服务器明确受理后才轮换。 */
export interface FileDraft {
  getLocation: (create?: boolean) => SpaceLocation;
  release: (draftId: string) => void;
}

/** 浏览、恢复和删除同一对话时统一定位当前标签页内的上传草稿。 */
export function fileDraftKey(storage: string, scope: string): string {
  return "b1:file-draft:" + storage + ":" + scope;
}

/** 资料区明确保存到尚未受理的会话时，即使没输入问题也应恢复其统计窗口。 */
export function retainDraft(draftId: string): void {
  try { sessionStorage.setItem("b1:retained:" + draftId, "1"); }
  catch { /* 禁用存储时只使用当前页面的草稿。 */ }
}

/** 仅打开浏览器目录不会把一个空会话当作有资料的草稿保留。 */
export function hasRetainedDraft(storage: string, scope: string): boolean {
  const draftId = sessionStorage.getItem(fileDraftKey(storage, scope));
  return Boolean(draftId && sessionStorage.getItem("b1:retained:" + draftId));
}

/** 工作台与其输入框以同一位置浏览、暂存与选入文件。禁用存储时只保留本页草稿。 */
export function useFileDraft(shopId: string | undefined, draftKey: string, sessionId?: string): FileDraft {
  const fallback = useRef(new Map<string, string>());
  const key = fileDraftKey(shopId ?? "", sessionId ?? draftKey);
  return {
    /** 只在实际浏览或上传时创建草稿，单纯发送文字不创建空绑定。 */
    getLocation(create: boolean = true): SpaceLocation {
      if (!shopId) return {};
      let draftId = fallback.current.get(key);
      try { draftId ??= sessionStorage.getItem(key) ?? undefined; }
      catch { /* 已禁用标签页存储。 */ }
      if (!draftId && create) {
        draftId = requestUuid();
        try { sessionStorage.setItem(key, draftId); }
        catch { fallback.current.set(key, draftId); }
      }
      return { ...(sessionId ? { sessionId } : {}), ...(draftId ? { draftId } : {}) };
    },
    /** 重连可能再次接收旧回执，不能误清之后创建的草稿。 */
    release(draftId: string): void {
      if (fallback.current.get(key) === draftId) fallback.current.delete(key);
      try {
        if (sessionStorage.getItem(key) === draftId) sessionStorage.removeItem(key);
        sessionStorage.removeItem("b1:retained:" + draftId);
      } catch { /* 禁用存储时只释放当前工作台的副本。 */ }
    },
  };
}
