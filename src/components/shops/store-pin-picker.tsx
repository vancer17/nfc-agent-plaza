"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { X } from "lucide-react";
import { MapPinPicker as OpenMapPicker } from "./map-pin-picker";
import { hasBaiduMaps } from "./baidu-maps";
import styles from "./map-pin.module.css";

const BaiduPicker = dynamic(() => import("./baidu-pin-picker").then(m => m.BaiduPinPicker), { ssr: false });

function MapStatus({ failed, onClose, onFallback }: {
  failed: boolean; onClose: () => void; onFallback: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return <dialog ref={dialog} className={styles.dialog} aria-label="标注门店入口"
    onCancel={e => { e.preventDefault(); onClose(); }}>
    <header className={styles.head}><h2>标注门店入口</h2><button className={styles.close} type="button"
      aria-label="关闭地图选点" onClick={onClose}><X size={18}/></button></header>
    <div className={styles.dialogBody}><p className={styles.notice} role="status">
      {failed ? "暂时无法读取门店地图设置。" : "正在打开门店地图…"}
    </p>{failed && <button type="button" className="b-button-secondary" onClick={onFallback}>使用备用地图</button>}</div>
  </dialog>;
}

function PickerForShop(props: ComponentProps<typeof OpenMapPicker>) {
  const [mode, setMode] = useState<"loading" | "baidu" | "open" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    void hasBaiduMaps(props.shopId, controller.signal).then(available => {
      if (!controller.signal.aborted) setMode(available ? "baidu" : "open");
    }).catch(() => { if (!controller.signal.aborted) setMode("error"); });
    return () => controller.abort();
  }, [props.shopId]);
  if (mode === "open") return <OpenMapPicker {...props}/>;
  if (mode === "baidu") return <BaiduPicker {...props} onFallback={() => setMode("open")}/>;
  return <MapStatus failed={mode === "error"} onClose={props.onClose} onFallback={() => setMode("open")}/>;
}

export function MapPinPicker(props: ComponentProps<typeof OpenMapPicker>) {
  return <PickerForShop key={props.shopId} {...props}/>;
}
