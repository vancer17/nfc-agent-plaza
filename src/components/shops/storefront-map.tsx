/** 首页地图使用已开放门店的显示坐标；商户预览使用当前表单草稿。 */
"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MapPin, Minus, Plus } from "lucide-react";
import "leaflet/dist/leaflet.css";
import { pinToWgs84, type ShopMapPin, type StorefrontMapDisplay } from "@/domain/shop-map";
import { convertBaiduPoint, getBaiduBrowserAk } from "./baidu-maps";
import { shopRequest } from "./shop-admin";
import { drawStorefrontMap, type MapStatus, type StorefrontMapMode } from "./storefront-map-renderer";
import styles from "./storefront-map.module.css";

type DisplayPin = Pick<ShopMapPin, "lat" | "lng" | "crs" | "source">;
interface MapProps {
  shopId?: string;
  cardId?: string;
  pin?: DisplayPin | null;
  name: string;
  mode: StorefrontMapMode;
  expandedHost?: HTMLElement | null;
  preview?: boolean;
}

async function readDisplay(
  preview: boolean, shopId: string | undefined, cardId: string | undefined, pin: DisplayPin | null, signal: AbortSignal,
): Promise<StorefrontMapDisplay> {
  if (!preview) {
    if (!cardId) throw new Error();
    const { map } = await shopRequest<{ map: StorefrontMapDisplay }>(
      "/api/shop-map/" + encodeURIComponent(cardId), { signal },
    );
    return map;
  }
  if (!pin) throw new Error();
  if (pin.source !== "baidu") return { provider: "osm", crs: "wgs84", ...pinToWgs84(pin) };
  if (!shopId) throw new Error();
  const [browserAk, at] = await Promise.all([
    getBaiduBrowserAk(shopId, signal), convertBaiduPoint(shopId, pin, pin.crs, "bd09ll", signal),
  ]);
  if (!browserAk) throw new Error();
  return { provider: "baidu", crs: "bd09ll", browserAk, lat: at.lat, lng: at.lng };
}

export function StorefrontMap(props: MapProps) {
  const [attempt, setAttempt] = useState(0);
  const { shopId, cardId, name, pin, preview } = props;
  const identity = [shopId, cardId, preview, name, pin?.lat, pin?.lng, pin?.crs, pin?.source, attempt].join("/");
  return <MapCanvas key={identity} {...props} retry={() => setAttempt(n => n + 1)} />;
}

function MapCanvas({ shopId, cardId, name, mode, expandedHost, pin, preview = false, retry }: MapProps & { retry(): void }) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const currentMode = useRef(mode);
  const view = useRef<Awaited<ReturnType<typeof drawStorefrontMap>> | null>(null);
  const [status, setStatus] = useState<MapStatus>("loading");
  const lat = pin?.lat, lng = pin?.lng, crs = pin?.crs, source = pin?.source;

  // 折展只移动底图节点，保留 SDK 实例、缩放比例和已加载的瓦片。
  useLayoutEffect(() => {
    if (canvas.current) host.current?.append(canvas.current);
    currentMode.current = mode;
    view.current?.resize();
    view.current?.setMode(mode);
  }, [mode, expandedHost]);

  useEffect(() => {
    const container = host.current;
    if (!container) return;
    // 独立节点使快速切店和异步 SDK 清理不会碰到下一实例的底图。
    const target = document.createElement("div");
    target.className = styles.canvas;
    canvas.current = target;
    container.append(target);
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => report("failed"), 15000);
    function report(next: MapStatus) {
      if (signal.aborted) return;
      if (next === "ready") window.clearTimeout(timer);
      setStatus(next);
    }
    const draft = lat != null && lng != null && crs && source ? { lat, lng, crs, source } : null;
    void readDisplay(preview, shopId, cardId, draft, signal).then(async display => {
      signal.throwIfAborted();
      const map = await drawStorefrontMap(target, display, name, signal, report);
      if (signal.aborted) { map.destroy(); return; }
      view.current = map;
      map.setMode(currentMode.current);
    }).catch(() => report("failed"));
    const resize = new ResizeObserver(() => view.current?.resize());
    resize.observe(target);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      resize.disconnect();
      view.current?.destroy();
      view.current = null;
      canvas.current = null;
      target.remove();
    };
  }, [preview, shopId, cardId, name, lat, lng, crs, source]);

  const frame = <div className={styles.frame} data-map-mode={mode} data-map-status={status}>
    <div ref={host} className={styles.host} aria-label={name + "地图预览"} />
    {status !== "ready" && <div className={styles.feedback} role="status">
      <MapPin size={15} aria-hidden="true" />
      <span>{status === "failed" ? "地图暂不可用" : "正在加载地图"}</span>
      {status === "failed" && <button type="button" aria-label="重试地图" onClick={retry}>重试</button>}
    </div>}
    {mode === "expanded" && status === "ready" && <div className={styles.zoom} role="group" aria-label="地图比例尺">
      <button type="button" aria-label="放大地图比例尺" onClick={() => view.current?.zoomBy(1)}><Plus size={17}/></button>
      <button type="button" aria-label="缩小地图比例尺" onClick={() => view.current?.zoomBy(-1)}><Minus size={17}/></button>
    </div>}
  </div>;
  return mode === "expanded" && expandedHost ? createPortal(frame, expandedHost) : frame;
}
