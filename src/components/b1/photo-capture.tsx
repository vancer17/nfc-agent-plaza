/** 拍摄或选取门店照片，交给当前草稿的资料上传队列。 */
"use client";

import {useEffect, useRef, useState} from "react";
import {Camera, ImagePlus, X} from "lucide-react";
import styles from "./field.module.css";

export const photoAccept="image/jpeg,image/png,image/webp";
export function DesktopCamera({onPhoto,onChoose,onClose}:{onPhoto:(file:File)=>void;onChoose:()=>void;onClose:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const video=useRef<HTMLVideoElement>(null);
  const [error,setError]=useState("");
  const [ready,setReady]=useState(false);
  useEffect(()=>{
    dialog.current?.showModal();
    let closed=false, stream:MediaStream|undefined;
    async function start(){
      try{
        if(!navigator.mediaDevices?.getUserMedia)throw new Error("当前页面无法调用电脑摄像头。可使用 HTTPS 打开，或选择已有照片。");
        stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:"environment"},width:{ideal:1920}}});
        if(closed){stream.getTracks().forEach(track=>track.stop());return;}
        if(video.current){video.current.srcObject=stream;await video.current.play();}
      }catch(cause){
        if(closed)return;
        const name=cause instanceof Error?cause.name:"";
        setError(name==="NotAllowedError"?"相机权限未开启，可在浏览器中允许访问，或选择已有照片。":name==="NotFoundError"?"没有检测到摄像头，可选择已有照片。":cause instanceof Error&&cause.message.startsWith("当前页面")?cause.message:"摄像头暂不可用，可关闭其他占用相机的应用后重试，或选择已有照片。");
      }
    }
    void start();
    return ()=>{closed=true;stream?.getTracks().forEach(track=>track.stop());};
  },[]);
  const alive=useRef(false);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
  function take(){
    const source=video.current;if(!source?.videoWidth || !source.videoHeight)return;
    const scale=Math.min(1,1920/Math.max(source.videoWidth,source.videoHeight));
    const canvas=document.createElement("canvas");canvas.width=Math.round(source.videoWidth*scale);canvas.height=Math.round(source.videoHeight*scale);
    const context=canvas.getContext("2d");if(!context)return;
    context.drawImage(source,0,0,canvas.width,canvas.height);
    canvas.toBlob(blob=>{
      if(!alive.current)return;
      if(!blob){setError("未能保存本次拍摄，请重试。");return;}
      onPhoto(new File([blob],"门店现场-"+Date.now()+".jpg",{type:"image/jpeg"}));onClose();
    },"image/jpeg",0.9);
  }
  return <dialog ref={dialog} className={styles.camera} aria-label="拍摄门店现场" onCancel={onClose}>
    <header><strong>拍摄门店现场</strong><button type="button" aria-label="关闭摄像头" onClick={onClose}><X size={18}/></button></header>
    {error?<p role="alert">{error}</p>:<video ref={video} autoPlay playsInline muted aria-label="摄像头实时预览" onLoadedData={()=>setReady(true)}/>}
    <footer><button type="button" onClick={()=>{onChoose();onClose();}}><ImagePlus size={16}/>选择已有照片</button>
      <button type="button" disabled={!ready||!!error} onClick={take}><Camera size={16}/>拍下此画面</button></footer>
  </dialog>;
}
