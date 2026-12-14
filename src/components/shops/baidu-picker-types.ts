import type { Position } from "./map-pin-region";

/** Browser SDK is supplied by the authenticated Baidu script, not by the UI component package. */
type Listener = (event: { latlng?: Position; point?: Position }) => void;
interface Events {
  addEventListener(name: string, listener: Listener): void;
  removeEventListener(name: string, listener: Listener): void;
}
export interface BaiduMarker extends Events {
  getPosition(): Position;
  enableDragging(): void;
}
export interface BaiduLabel {
  setStyle?(style: Record<string, string>): void;
  hide?(): void;
  show?(): void;
}
export interface BaiduMap extends Events {
  centerAndZoom(point: string | Position, zoom: number): void;
  getCenter(): Position;
  getZoom(): number;
  setZoom(zoom: number): void;
  enableScrollWheelZoom(enabled?: boolean): void;
  enableDragging?(): void;
  disableDragging?(): void;
  disablePinchToZoom?(): void;
  checkResize?(): void;
  enableResizeOnCenter?(): void;
  setCenter?(point: Position): void;
  disableDoubleClickZoom?(): void;
  disableScrollWheelZoom?(): void;
  addOverlay(overlay: BaiduMarker | BaiduLabel): void;
  removeOverlay(marker: BaiduMarker): void;
  destroy?(): void;
}
export interface BaiduPoi {
  title?: string;
  name?: string;
  city?: string;
  district?: string;
  address?: string;
  point?: Position;
  uid?: string;
  tag?: string | string[];
}
interface SearchResults {
  getCurrentNumPois(): number;
  getPoi(i: number): BaiduPoi | null;
}
export interface BaiduMapSdk {
  Geocoder?: new () => {
    getLocation(
      point: Position,
      callback: (result: { addressComponents?: { city?: string; district?: string } } | null) => void,
    ): void;
  };
  Map: new (element: HTMLElement, options?: object) => BaiduMap;
  Point: new (lng: number, lat: number) => Position;
  Size: new (width: number, height: number) => object;
  Icon: new (url: string, size: object, options: { anchor: object }) => object;
  Label?: new (html: string, options: { position: Position; offset: object }) => BaiduLabel;
  Marker: new (point: Position, options?: { icon?: object; enableDragging?: boolean; enableClicking?: boolean; title?: string }) => BaiduMarker;
  LocalSearch: new (
    city: string,
    options: {
      pageCapacity: number;
      onSearchComplete: (results: SearchResults | SearchResults[]) => void;
    },
  ) => { search(query: string): void; getStatus(): number; clearResults?(): void };
}
