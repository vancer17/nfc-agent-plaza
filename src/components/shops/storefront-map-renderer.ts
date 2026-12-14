/** 顾客地图只允许浏览底图。折展时保留实例、比例尺与入口标记。 */
import type { StorefrontMapDisplay } from "@/domain/shop-map";
import { loadBaiduMaps } from "./baidu-maps";
import { shopEntranceIcon, shopTileLayer } from "./leaflet-shop-layer";
import styles from "./storefront-map.module.css";

export type StorefrontMapMode = "compact" | "expanded";
export type MapStatus = "loading" | "ready" | "failed";

interface MapView {
  setMode(mode: StorefrontMapMode): void;
  resize(): void;
  zoomBy(delta: number): void;
  destroy(): void;
}

export async function drawStorefrontMap(
  target: HTMLDivElement,
  display: StorefrontMapDisplay,
  name: string,
  signal: AbortSignal,
  onStatus: (next: MapStatus) => void,
): Promise<MapView> {
  const text = document.createElement("span");
  text.textContent = name;
  if (display.provider === "baidu") {
    const sdk = await loadBaiduMaps(display.browserAk);
    signal.throwIfAborted();
    const view = new sdk.Map(target, { enableMapClick: false, minZoom: 4, maxZoom: 19 });
    const point = new sdk.Point(display.lng, display.lat);
    const marker = new sdk.Marker(point, { title: name, enableDragging: false, enableClicking: false });
    const label = sdk.Label ? new sdk.Label(text.outerHTML, { position: point, offset: new sdk.Size(14, -24) }) : null;
    label?.setStyle?.({
      color: "#23334b", backgroundColor: "#ffffff", border: "1px solid #d7e0ec", borderRadius: "5px",
      padding: "3px 7px", fontSize: "12px", maxWidth: "11rem", overflow: "hidden", textOverflow: "ellipsis",
    });
    // 百度默认在尺寸变化时保持左上角地理坐标；媒体卡片折展需保留视口中心。
    view.enableResizeOnCenter?.();
    view.disableScrollWheelZoom?.();
    view.disableDoubleClickZoom?.();
    view.disablePinchToZoom?.();
    view.addEventListener("tilesloaded", () => onStatus("ready"));
    view.centerAndZoom(point, 17);
    view.addOverlay(marker);
    if (label) view.addOverlay(label);
    return {
      setMode(mode) {
        if (mode === "expanded") {
          view.enableDragging?.();
          if ("enablePinchToZoom" in view && typeof view.enablePinchToZoom === "function") view.enablePinchToZoom();
        } else {
          view.disableDragging?.();
          view.disablePinchToZoom?.();
        }
        if (view.setCenter) view.setCenter(point);
        else view.centerAndZoom(point, view.getZoom() || 17);
      },
      resize() { view.checkResize?.(); },
      zoomBy(delta) { view.setZoom(Math.max(4, Math.min(19, view.getZoom() + delta))); },
      destroy() { view.destroy?.(); },
    };
  }

  const L = await import("leaflet");
  signal.throwIfAborted();
  const coords: [number, number] = [display.lat, display.lng];
  const view = L.map(target, {
    zoomControl: false, dragging: false, scrollWheelZoom: false, touchZoom: false,
    doubleClickZoom: false, boxZoom: false, keyboard: false, tapHold: false, minZoom: 4, maxZoom: 19,
  }).setView(coords, 16);
  view.attributionControl.setPrefix(false);
  const marker = L.marker(coords, {
    title: name, alt: name, keyboard: false, draggable: false, interactive: false, icon: shopEntranceIcon(L),
  }).addTo(view);
  marker.bindTooltip(text, { permanent: true, direction: "right", offset: [15, -17], className: styles.pinLabel });
  const tiles = shopTileLayer(L);
  tiles.on("tileload", () => onStatus("ready"));
  tiles.on("load", () => {
    const loaded = tiles.getContainer()?.querySelector(".leaflet-tile-loaded");
    onStatus(loaded ? "ready" : "failed");
  });
  tiles.addTo(view);
  return {
    setMode(mode) {
      // 仅在独立大图内接管触摸手势，卡片上的纵向滑动始终浏览页面。
      if (mode === "expanded") {
        view.dragging.enable();
        view.touchZoom.enable();
      } else {
        view.dragging.disable();
        view.touchZoom.disable();
      }
      view.setView(coords, view.getZoom(), { animate: false });
    },
    resize() { view.invalidateSize({ animate: false }); },
    zoomBy(delta) { view.setZoom(view.getZoom() + delta); },
    destroy() { view.remove(); },
  };
}
