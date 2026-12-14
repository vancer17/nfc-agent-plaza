/** 仅在经营者点击后查询一次设备位置，确认地点后才允许随诊断提交。 */
"use client";

import {useRef, useState, type FormEvent} from "react";
import {MapPin, LocateFixed, Search} from "lucide-react";
import type {B1LocationInput} from "@/domain/b1/diagnosis";
import styles from "./diagnosis.module.css";

interface Position {latitude:number; longitude:number; accuracy?:number}

export function LocationForm({address,shopName,saved,disabled,submit,skip}:{
  address:string; shopName?:string; saved:B1LocationInput|null; disabled:boolean;
  submit(input:B1LocationInput):void; skip():void;
}) {
  const [label,setLabel] = useState(saved?.label || address);
  const [position,setPosition] = useState<Position|null>(()=>saved?.latitude!=null && saved.longitude!=null ?
    {latitude:saved.latitude,longitude:saved.longitude}:null);
  const [save,setSave] = useState(saved?.save ?? false);
  const [locating,setLocating] = useState(false);
  const [message,setMessage] = useState("");
  const pending = useRef(0);
  function locate() {
    if (!navigator.geolocation || !window.isSecureContext) {
      setMessage("当前页面无法使用设备定位，可直接填写门店地址或商圈。");return;
    }
    const sequence=++pending.current;
    setLocating(true); setMessage("");
    navigator.geolocation.getCurrentPosition(result=>{
      if (sequence!==pending.current) return;
      const {latitude,longitude,accuracy}=result.coords;
      setPosition({latitude,longitude,accuracy});setLocating(false);
      setMessage("已取得设备位置，请核对门店后确认。");
    },error=>{
      if (sequence!==pending.current) return;
      setLocating(false);setMessage(error.code===1?"定位未获授权，可直接填写门店地址或商圈。":
        "暂时无法获取设备位置，可手动填写或重新定位。");
    },{timeout:9000,maximumAge:0,enableHighAccuracy:false});
  }
  function send(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!label.trim()) return;
    submit({kind:"location",label:label.trim(),save,revision:saved?.revision ?? 0,
      ...(position?{latitude:position.latitude,longitude:position.longitude}:{})});
  }
  return <form onSubmit={send} className={styles.form}>
    <label className={styles.field}><span>确认门店地址或所属商圈</span>
      <input required maxLength={160} disabled={disabled} value={label} placeholder="例如，静安寺商圈 · 南京西路 × 号"
        onChange={e=>{++pending.current;setLocating(false);setPosition(null);setMessage("");setLabel(e.target.value);}}/></label>
    <div className={styles.actions}>
      {(label.trim() || shopName) && <a className="b-button-secondary" href={"https://uri.amap.com/search?"+new URLSearchParams({
        keyword:label.trim() || shopName || "",view:"list",callnative:"0",src:"nfc-agent-plaza"
      })} target="_blank" rel="noreferrer" onClick={()=>setMessage("已在新标签页打开地图。核对后请回到这里填写并确认店址。")}>
        <Search size={15} aria-hidden/>在地图搜索门店或地址</a>}
      <button type="button" className="b-button-secondary" onClick={locate} disabled={disabled||locating}>
        <LocateFixed size={15} aria-hidden/>{locating?"正在定位…":"我在店内，使用当前位置"}
      </button>
      {address && address!==label && <button type="button" className={styles.textButton} disabled={disabled}
        onClick={()=>{++pending.current;setLocating(false);setPosition(null);setLabel(address);setMessage("");}}>使用登记地址</button>}
    </div>
    {message && <p className={styles.hint} role="status">{message}</p>}
    {position && <div className={styles.location}><MapPin size={16} aria-hidden/>
      <div>候选位置 · {position.latitude.toFixed(5)}, {position.longitude.toFixed(5)}
        {position.accuracy!=null && <small>设备估计精度约 {Math.ceil(position.accuracy)} 米</small>}</div>
      <a href={"https://www.openstreetmap.org/?mlat="+position.latitude+"&mlon="+position.longitude+"#map=17/"+position.latitude+"/"+position.longitude}
        target="_blank" rel="noreferrer">在地图中核对</a>
      <button type="button" className={styles.textButton} disabled={disabled} onClick={()=>{setPosition(null);setMessage("");}}>移除坐标</button>
    </div>}
    <label className={styles.choice}><input type="checkbox" checked={save} disabled={disabled}
      onChange={event=>setSave(event.target.checked)}/> 保存为本店私有诊断资料</label>
    <div className={styles.actions}><button type="submit" disabled={disabled || locating || !label.trim()} className="b-button-primary">
      {save?"确认并保存位置":"仅用于本次分析"}</button>
      <button type="button" className={styles.textButton} disabled={disabled} onClick={skip}>跳过定位</button></div>
  </form>;
}
