/** 标注与顾客地图共用 OSM 底图、署名及门店入口图标。 */
import type * as Leaflet from "leaflet";
import styles from "./map-pin.module.css";

export function shopTileLayer(L: typeof Leaflet) {
  return L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '© <a target="_blank" rel="noreferrer" href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
    noWrap: true,
    referrerPolicy: "strict-origin-when-cross-origin",
  });
}

export function shopEntranceIcon(L: typeof Leaflet) {
  return L.divIcon({
    className: styles.pin,
    html: "<span></span>",
    iconSize: [28, 36],
    iconAnchor: [14, 36],
  });
}
