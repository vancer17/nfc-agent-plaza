"use client";

import { useEffect, useRef, useState } from "react";
import type { ShopMapPin } from "@/domain/shop-map";
import { convertBaiduPoint, hasBaiduMaps, loadBaiduMaps } from "./baidu-maps";
import type { BaiduMap } from "./baidu-picker-types";
import { PinMap } from "./pin-map";
import styles from "./map-pin.module.css";

interface PreviewProps {
  shopId?: string;
  name: string;
  pin: ShopMapPin;
}

function BaiduPreview({ shopId, name, pin }: PreviewProps) {
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("正在载入入口地图…");
  const { lat, lng, crs } = pin;
  useEffect(() => {
    const el = container.current;
    if (!el || !shopId) return;
    const abort = new AbortController();
    let map: BaiduMap | undefined;
    async function render(id: string, target: HTMLDivElement) {
      if (!await hasBaiduMaps(id, abort.signal)) throw new Error();
      const [sdk, at] = await Promise.all([
        loadBaiduMaps(), convertBaiduPoint(id, { lat, lng }, crs, "bd09ll", abort.signal),
      ]);
      abort.signal.throwIfAborted();
      const view = new sdk.Map(target, { enableMapClick: false });
      map = view;
      const entrance = new sdk.Point(at.lng, at.lat);
      view.centerAndZoom(entrance, 18);
      view.disableDragging?.();
      view.disableDoubleClickZoom?.();
      view.disableScrollWheelZoom?.();
      view.addOverlay(new sdk.Marker(entrance, { title: name }));
      setStatus("");
    }
    void render(shopId, el).catch(() => {
      if (!abort.signal.aborted) setStatus("入口已保存，百度地图预览暂不可用。");
    });
    return () => { abort.abort(); map?.destroy?.(); };
  }, [shopId, lat, lng, crs, name]);
  return <div className={styles.miniWrap}>
    <div className={styles.map} ref={container} aria-label={name + "地图预览"} />
    {(status || !shopId) && <span role="status" className={styles.network}>{shopId ? status : "请在门店资料页查看地图"}</span>}
  </div>;
}

export function StorePinPreview(props: PreviewProps) {
  if (props.pin.source !== "baidu") return <PinMap pin={props.pin} name={props.name} compact />;
  return <BaiduPreview {...props} key={[props.shopId, props.pin.lat, props.pin.lng].join("/")} />;
}
