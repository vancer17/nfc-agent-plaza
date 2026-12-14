/** 经营诊断资料面板与输入框共享的文件引用及作用域。 */
"use client";

import {createContext} from "react";
import type {FieldEvidence} from "@/domain/b1/history";

export interface FileRef {id:string;title:string;mime?:string;url?:string}
export function toFileRef(item:FileRef):FileRef {
  const {id,title,mime,url}=item;
  return {id,title,...(mime?{mime}:{}),...(url?{url}:{})};
}
export interface SpaceLocation {sessionId?:string;draftId?:string}
export interface SpaceRequest extends SpaceLocation {
  mode:"browse"|"pick"|"sources"|"note";
  turnId?:string;
  question?:string;
  fieldEvidence?:FieldEvidence[];
  selected?:FileRef[];
  onChoose?:(items:FileRef[])=>void;
}
export interface SpaceActions {
  open:(request:SpaceRequest)=>void;
  register:(receive:(items:FileRef[])=>void)=>()=>void;
}
export const SpaceContext=createContext<SpaceActions|null>(null);

/** HTTP 局域网地址也可使用 Web Crypto 随机字节。 */
export function requestUuid():string {
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
  const hex=Array.from(bytes,x=>x.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}
const draftFallback=new Map<string,string>();
export function filesLocation(shopId:string,draftKey:string,sessionId?:string):SpaceLocation {
  if(sessionId)return {sessionId};
  const key="b1:file-draft:"+shopId+":"+draftKey;
  try {
    const stored=sessionStorage.getItem(key);
    if(stored)return {draftId:stored};
    const id=draftFallback.get(key)||requestUuid();sessionStorage.setItem(key,id);return {draftId:id};
  } catch {
    const id=draftFallback.get(key)||requestUuid();draftFallback.set(key,id);return {draftId:id};
  }
}
