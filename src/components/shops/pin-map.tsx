/** 商户地图与迷你预览使用同一 WGS84 底图。经纬度只在经营者主动点击或拖动时更新。 */
"use client";
import { useEffect, useRef, useState } from "react";
import type * as Leaflet from "leaflet";
import "leaflet/dist/leaflet.css";
import { pinToWgs84, type ShopMapPin } from "@/domain/shop-map";
import type { DevicePosition } from "./map-picker-device";
import { shopEntranceIcon, shopTileLayer } from "./leaflet-shop-layer";
import styles from "./map-pin.module.css";

type Coords = { lat: number; lng: number };

export function PinMap({
  pin,
  name,
  onPick,
  device,
  onNavigate,
  onMapReady,
  compact = false,
}: {
  pin?: ShopMapPin | null;
  name: string;
  compact?: boolean;
  device?: DevicePosition | null;
  onNavigate?: () => void;
  onMapReady?: (map: Leaflet.Map | null) => void;
  onPick?: (at: Coords) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<Leaflet.Map | null>(null);
  const marker = useRef<Leaflet.Marker | null>(null);
  const library = useRef<typeof Leaflet | null>(null);
  const pick = useRef(onPick);
  const navigate = useRef(onNavigate);
  const mapReady = useRef(onMapReady);
  const [canPickCenter, setCanPickCenter] = useState(false);
  const initialPin = useRef(pin);
  const [ready, setReady] = useState(false);
  const [networkError, setNetworkError] = useState(false);

  useEffect(() => {
    pick.current = onPick;
    navigate.current = onNavigate;
    mapReady.current = onMapReady;
  }, [onPick, onMapReady, onNavigate]);
  useEffect(() => {
    let disposed = false;
    const node = container.current;
    if (!node) return;
    let observer: ResizeObserver | undefined;
    void import("leaflet")
      .then((L) => {
        if (disposed) return;
        library.current = L;
        const start = initialPin.current ? pinToWgs84(initialPin.current) : null;
        const live = L.map(node, {
          zoomControl: false,
          dragging: !compact,
          scrollWheelZoom: !compact,
          touchZoom: !compact,
          doubleClickZoom: !compact,
          keyboard: !compact,
          boxZoom: !compact,
          maxBounds: [
            [-85, -180],
            [85, 180],
          ],
          maxBoundsViscosity: 0.9,
        }).setView(start ? [start.lat, start.lng] : [35, 104], start ? 16 : 4);
        map.current = live;
        live.attributionControl.setPrefix(false);
        const layer = shopTileLayer(L);
        layer.on("tileerror", () => {
          if (!disposed) setNetworkError(true);
        });
        layer.on("tileload", () => {
          if (!disposed) setNetworkError(false);
        });
        layer.addTo(live);
        if (!compact) {
          const updatePrecision = () => setCanPickCenter(live.getZoom() >= 16);
          live.on("zoomend", updatePrecision);
          updatePrecision();
          live.on("click", (e: Leaflet.LeafletMouseEvent) => {
            if (live.getZoom() < 16) {
              live.setView(e.latlng, Math.min(16, live.getZoom() + 3));
              return;
            }
            pick.current?.(e.latlng.wrap());
          });
        }
        mapReady.current?.(live);
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(() => live.invalidateSize());
          observer.observe(node);
        }
        setReady(true);
      })
      .catch(() => {
        if (!disposed) setNetworkError(true);
      });
    return () => {
      disposed = true;
      observer?.disconnect();
      mapReady.current?.(null);
      map.current?.remove();
      map.current = null;
      marker.current = null;
    };
  }, [compact]);

  useEffect(() => {
    const live = map.current;
    const L = library.current;
    if (!ready || !live || !L || !device || compact) return;
    const at: [number, number] = [device.lat, device.lng];
    const overlays = L.layerGroup().addTo(live);
    const blue = getComputedStyle(live.getContainer()).getPropertyValue("--accent").trim() || "#396bda";
    L.circle(at, {
      radius: device.accuracy,
      color: blue,
      weight: 1,
      opacity: 0.3,
      fillOpacity: 0.08,
      interactive: false,
    }).addTo(overlays);
    const dot = L.circleMarker(at, {
      radius: 7,
      color: "white",
      weight: 2.5,
      fillColor: blue,
      fillOpacity: 1,
      interactive: false,
    }).addTo(overlays);
    dot.getElement()?.setAttribute("aria-label", "设备当前位置");
    dot.getElement()?.setAttribute("role", "img");
    return () => {
      overlays.remove();
    };
  }, [ready, device, compact]);

  useEffect(() => {
    const live = map.current,
      L = library.current;
    if (!ready || !live || !L) return;
    if (!pin) {
      marker.current?.remove();
      marker.current = null;
      return;
    }
    const at = pinToWgs84(pin),
      coords: [number, number] = [at.lat, at.lng];
    if (!marker.current) {
      marker.current = L.marker(coords, {
        draggable: !compact,
        title: name,
        alt: name,
        keyboard: !compact,
        icon: shopEntranceIcon(L),
      }).addTo(live);
      marker.current.on("dragend", () => {
        const next = marker.current?.getLatLng();
        if (next) pick.current?.(next.wrap());
      });
    } else marker.current.setLatLng(coords);
    live.setView(coords, compact ? 16 : Math.max(16, live.getZoom()), { animate: false });
  }, [ready, pin, name, compact]);

  return (
    <div className={compact ? styles.miniWrap : styles.mapWrap}>
      <div
        className={styles.map}
        ref={container}
        onPointerDown={() => navigate.current?.()}
        onWheel={() => navigate.current?.()}
        onKeyDown={() => navigate.current?.()}
        aria-label={compact ? name + "地图预览" : "点选或拖动标记确定门店入口"}
      />
      {networkError && (
        <span className={styles.network} role="status">
          底图暂未加载，可使用坐标核对位置
        </span>
      )}
      {!compact && ready && (
        <button
          type="button"
          className={styles.centerButton}
          data-map-center
          disabled={!canPickCenter}
          title={canPickCenter ? "将地图中心选为入口" : "请先放大到街道，或搜索附近地标"}
          onClick={() => {
            const center = map.current?.getCenter();
            if (center) pick.current?.(center.wrap());
          }}
        >
          {canPickCenter ? "选取地图中心" : "放大地图后可选入口"}
        </button>
      )}
    </div>
  );
}
