"use client";

import {useCallback,useEffect,useRef,useState} from "react";
import {workspaceAttachmentLimit} from "@/domain/b1/workspace";
import {requestUuid,type FileRef,type SpaceLocation} from "./space-context";
import {uploadProblem,uploadWorkspaceFile} from "./workspace-upload";

export interface PendingFile {id:string;name:string;location:SpaceLocation;order?:number;error?:string}
const memory=new Map<string,File>();
let opening:Promise<IDBDatabase>|undefined;

function database():Promise<IDBDatabase>{
  if(!opening)opening=new Promise<IDBDatabase>((resolve,reject)=>{
    const request=indexedDB.open("b1-pending-uploads",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("files");
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{
      const db=request.result;
      db.onversionchange=()=>{db.close();opening=undefined;};
      const cursor=db.transaction("files","readwrite").objectStore("files").openCursor();
      cursor.onsuccess=()=>{const row=cursor.result;if(row){if(row.value.expires<=Date.now())row.delete();row.continue();}};
      resolve(db);
    };
  });
  return opening;
}

async function remember(id:string,file:File) {
  memory.set(id,file);
  try{
    const db=await database();
    if(!memory.has(id))return;
    const tx=db.transaction("files","readwrite");
    tx.objectStore("files").put({file,expires:Date.now()+86400000},id);
    await new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});
  }catch{/* 禁用本机持久化时，切换会话和重试仍可复用本页原件。 */}
}
export async function pendingOriginal(id:string):Promise<File|undefined>{
  const file=memory.get(id);
  if(file)return file;
  try {
    const db=await database(),request=db.transaction("files").objectStore("files").get(id);
    return await new Promise<File|undefined>((resolve,reject)=>{
      request.onsuccess=()=>resolve(request.result?.file);
      request.onerror=()=>reject(request.error);
    });
  }catch{return undefined;}
}
async function forget(id:string){
  memory.delete(id);
  try{const db=await database();db.transaction("files","readwrite").objectStore("files").delete(id);}catch{/* 本机未启用持久化。 */}
}
function restore(key:string):PendingFile[]{
  try{return JSON.parse(sessionStorage.getItem(key)||"[]") as PendingFile[];}catch{return [];}
}

/** 完成上传前，文件原件与服务器幂等标识归属于当前草稿。卸载只断开传输。 */
export function useComposerUploads(storageKey:string,base:string|null,onReady:(ref:FileRef,order:number)=>void) {
  const key=storageKey+":uploads";
  const [pending,setPending]=useState(()=>base?restore(key):[]);
  const jobs=useRef(pending);
  const running=useRef(new Map<string,AbortController>());
  const replace=useCallback((next:PendingFile[])=>{
    jobs.current=next;
    try{if(next.length)sessionStorage.setItem(key,JSON.stringify(next));else sessionStorage.removeItem(key);}catch{/* 内存中继续。 */}
    setPending(next);
  },[key]);
  useEffect(()=>{
    const active=running.current;
    return ()=>{for(const controller of active.values())controller.abort();active.clear();};
  },[]);
  useEffect(()=>{
    if(!base)return;
    const active=running.current;
    for(const job of jobs.current){
      if(active.size>=2)break;
      if(job.error||active.has(job.id))continue;
      const controller=new AbortController();
      active.set(job.id,controller);
      void (async()=>{
        try{
          const file=await pendingOriginal(job.id);
          controller.signal.throwIfAborted();
          if(!file)throw new Error("本机原件已不可用，请移除此项并重新选择文件。");
          const ref=await uploadWorkspaceFile(base,job.location,file,job.id,"session",controller.signal);
          if(active.get(job.id)!==controller)return;
          active.delete(job.id);
          onReady(ref,job.order??Date.now());
          replace(jobs.current.filter(x=>x.id!==job.id));
          void forget(job.id);
        }catch(error){
          if(active.get(job.id)!==controller)return;
          active.delete(job.id);
          const message=error instanceof Error?error.message:"上传未完成，请重试。";
          replace(jobs.current.map(item=>item.id===job.id?{...item,error:message}:item));
        }
      })();
    }
  },[pending,base,onReady,replace]);

  function enqueue(files:File[],location:SpaceLocation,selectedCount:number,lastSelected:number){
    if(!base)return "请切换到单店后添加文件。";
    let room=workspaceAttachmentLimit-selectedCount-jobs.current.length;
    let order=Math.max(Date.now(),lastSelected+1,...jobs.current.map(job=>(job.order??0)+1));
    const added:PendingFile[]=[],errors:string[]=[];
    for(const file of files){
      const problem=uploadProblem(file);
      if(problem){errors.push(file.name+" · "+problem);continue;}
      if(room<=0){errors.push("每次最多可添加 8 份资料。");break;}
      const id=requestUuid();
      void remember(id,file);
      added.push({id,name:file.name,location,order});room--;order++;
    }
    if(added.length)replace([...jobs.current,...added]);
    return errors.join(" ");
  }
  function remove(id:string){
    running.current.get(id)?.abort();running.current.delete(id);
    replace(jobs.current.filter(item=>item.id!==id));void forget(id);
  }
  function retry(id:string){replace(jobs.current.map(item=>item.id===id?{...item,error:undefined}:item));}
  return {pending,jobs,enqueue,remove,retry};
}

export function clipboardFiles(data:DataTransfer):File[]{
  const files=Array.from(data.files??[]);
  const items=files.length?files:Array.from(data.items??[]).filter(item=>item.kind==="file")
    .map(item=>item.getAsFile()).filter((file):file is File=>!!file);
  return items.map(file=>{
    const suffix:Record<string,string>={"image/png":".png","image/jpeg":".jpg","image/webp":".webp"};
    if(!file.name.includes(".")&&suffix[file.type])return new File([file],(file.name||"截图")+suffix[file.type],{type:file.type,lastModified:file.lastModified});
    return file;
  });
}
