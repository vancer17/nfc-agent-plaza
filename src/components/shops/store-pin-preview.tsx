/** 门店资料与经营诊断共用的只读入口位置预览。 */
"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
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

/** 仅在地图位置改变时重新定位，编辑店名只更新无障碍名称。 */
function BaiduPreview({ shopId, name, pin }: PreviewProps): ReactElement {
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "failed" | "ready">("loading");
  const { lat, lng, crs, label } = pin;
  useEffect(/** 切换门店或位置后中止尚未返回的坐标转换。 */ () => {
    const el = container.current;
    if (!el || !shopId) return;
    const abort = new AbortController();
    let map: BaiduMap | undefined;
    /** 保留服务端坐标系，只对当前预览做转换。 */
    async function render(id: string, target: HTMLDivElement): Promise<void> {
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
      view.addOverlay(new sdk.Marker(entrance, { title: label }));
      setStatus("ready");
    }
    void render(shopId, el).catch(/** 加载失败只影响预览，不代表标注已保存。 */ () => {
      if (!abort.signal.aborted) setStatus("failed");
    });
    return /** 卸载时释放地图实例。 */ () => { abort.abort(); map?.destroy?.(); };
  }, [shopId, lat, lng, crs, label]);
  const unavailable = !shopId || status === "failed";
  return <div className={styles.miniWrap} data-unavailable={unavailable || undefined}>
    <div className={styles.map} ref={container} aria-label={name + "地图预览"} />
    {status !== "ready" && <span role="status" className={styles.network}>
      {!shopId ? "请在门店资料页查看地图" : unavailable ? "暂时无法预览百度地图。" : "正在载入入口地图…"}
    </span>}
  </div>;
}

/** 保留历史手动标注和百度标注各自的渲染方式。 */
export function StorePinPreview(props: PreviewProps): ReactElement {
  if (props.pin.source !== "baidu") return <PinMap pin={props.pin} name={props.name} compact />;
  return <BaiduPreview {...props} key={[props.shopId, props.pin.lat, props.pin.lng, props.pin.crs, props.pin.label].join("/")} />;
}
