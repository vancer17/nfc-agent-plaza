"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { pinToWgs84, type ShopMapPin } from "@/domain/shop-map";
import { loadBaiduMaps, convertBaiduPoint } from "./baidu-maps";
import type { BaiduMap, BaiduMapSdk } from "./baidu-picker-types";
import { BaiduPlaceSearch, isLandmark, type PlaceSearchHandle, type PlaceRow } from "./baidu-place-search";
import {
  inside,
  needsAreaLookup,
  readScope,
  scopeLabel,
  type Region,
  type Scope,
  type Position,
} from "./map-pin-region";
import { shopRequest, errorText } from "./shop-admin";
import { deviceZoom, usePickerDevice } from "./map-picker-device";
import { PickerWorkspace } from "./picker-workspace";
import styles from "./map-pin.module.css";
import ui from "./baidu-pin.module.css";

function matchesScope(found: Scope, wanted: Scope) {
  const city = (s: string) => s.trim().replace(/市$/u, "");
  return (
    (!wanted.city || city(found.city) === city(wanted.city)) &&
    (!wanted.district || found.district === wanted.district)
  );
}

function mapAddress(sdk: BaiduMapSdk, point: Position, signal: AbortSignal): Promise<Scope | null> {
  return new Promise((resolve) => {
    if (signal.aborted || !sdk.Geocoder) {
      resolve(null);
      return;
    }
    const done = (area: Scope | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve(area);
    };
    const cancel = () => done(null);
    const timer = setTimeout(cancel, 6500);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      new sdk.Geocoder().getLocation(new sdk.Point(point.lng, point.lat), (result) => {
        const place = result?.addressComponents;
        done(place?.city ? { city: place.city, district: place.district } : null);
      });
    } catch {
      done(null);
    }
  });
}

type Draft = {
  verifiedScope?: boolean;
  point: Position;
  name: string;
  kind: "saved" | "landmark" | "venue" | "manual";
  uid?: string;
  address?: string;
};
interface Props {
  shopId: string;
  shopName: string;
  address: string;
  value?: ShopMapPin | null;
  valueLabel?: string;
  onSelect(pin: ShopMapPin): void;
  onClose(): void;
  onFallback(): void;
}

const dotUrl = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><circle cx="15" cy="15" r="14" fill="#4176fa" fill-opacity=".19"/><circle cx="15" cy="15" r="7" fill="#316af4" stroke="white" stroke-width="3"/></svg>',
);

export function BaiduPinPicker({ shopId, shopName, address, value, valueLabel = "已保存入口", onClose, onSelect, onFallback }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const search = useRef<PlaceSearchHandle>(null);
  const [lookup, setLookup] = useState<Scope>(() => readScope(address, true));
  const [resolved, setResolved] = useState<Scope | null>(null);
  const [region, setRegion] = useState<Region | null>(null);
  const [areaMessage, setAreaMessage] = useState("");
  const [notice, setNotice] = useState("");
  const [runtime, setRuntime] = useState<{ map: BaiduMap; sdk: BaiduMapSdk } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [zoom, setZoom] = useState(4);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mapReadyError, setMapReadyError] = useState(false);
  const device = usePickerDevice(!value);
  const ownerRequest = useRef<AbortController | null>(null);
  const regionRequest = useRef<AbortController | null>(null);
  const revision = useRef(0);
  // Camera intent is independent of the confirmed store pin and the city's search scope.
  const camera = useRef<"initial" | "saved" | "device" | "located" | "city" | "user">(value ? "saved" : "initial");
  const areaChosen = useRef(false);
  const activeLookup = useRef(lookup);
  useLayoutEffect(() => { activeLookup.current = lookup; }, [lookup]);
  const committedScope = resolved ?? lookup;
  const pendingArea = !resolved && needsAreaLookup(lookup);
  const city = pendingArea ? "" : committedScope.city;
  const district = committedScope.district;
  const endpoint = "/api/merchant/shops/" + encodeURIComponent(shopId) + "/map-pin";
  const label = (shopName.trim() || "门店") + "入口";

  function claimCamera() { camera.current = "user"; }
  function invalidate() {
    revision.current++;
    ownerRequest.current?.abort();
    setSaving(false);
    setDraft(null);
    setNotice("");
    claimCamera();
  }
  function manualPoint(point: Position) {
    if (!runtime || saving) return;
    if (runtime.map.getZoom() < 16) {
      setNotice("请先放大到街道，再点选顾客进店的位置。");
      return;
    }
    search.current?.clear();
    invalidate();
    setSearching(false);
    setDraft({ point: { lat: point.lat, lng: point.lng }, name: label, kind: "manual" });
  }
  const pointCallback = useRef(manualPoint);
  useLayoutEffect(() => { pointCallback.current = manualPoint; });
  useEffect(() => {
    const node = dialog.current,
      element = canvas.current;
    if (!node || !element) return;
    node.showModal();
    let disposed = false,
      map: BaiduMap | undefined;
    void loadBaiduMaps()
      .then((sdk) => {
        if (disposed) return;
        map = new sdk.Map(element);
        map.enableScrollWheelZoom(true);
        map.centerAndZoom(new sdk.Point(104, 35), 4);
        map.addEventListener("click", (e) => {
          const point = e.latlng || e.point;
          if (point) pointCallback.current(point);
        });
        const scene = map;
        map.addEventListener("zoomend", () => {
          if (!disposed) setZoom(scene.getZoom());
        });
        setRuntime({ map, sdk });
      })
      .catch(() => {
        if (!disposed) setMapReadyError(true);
      });
    return () => {
      disposed = true;
      ownerRequest.current?.abort();
      map?.destroy?.();
      node.close();
    };
  }, []);

  useEffect(() => {
    if (!lookup.city && !lookup.district) return;
    const ctl = new AbortController();
    regionRequest.current = ctl;
    let geometryTimer: ReturnType<typeof setTimeout> | undefined;
    async function resolve() {
      let area = lookup;
      if (needsAreaLookup(area)) {
        try {
          const identity = await shopRequest<Scope & { needsCity?: boolean }>(endpoint, {
            method: "POST",
            signal: ctl.signal,
            body: JSON.stringify({ mode: "area", ...lookup }),
          });
          if (ctl.signal.aborted) return;
          if (!identity.city || identity.needsCity) {
            setAreaMessage(identity.needsCity ? "存在同名区县，请补充城市。" : "请补充门店所在城市。");
            return;
          }
          area = { city: identity.city, district: identity.district };
          setResolved(area);
          setAreaMessage("");
        } catch {
          if (!ctl.signal.aborted) setAreaMessage("请补充门店所在城市以继续搜索。");
          return;
        }
      }
      // Search is already usable with the identified city. Remote administrative geometry only
      // positions the overview or excludes points outside the store's locality.
      geometryTimer = setTimeout(() => ctl.abort(), 6500);
      try {
        const data = await shopRequest<{ region?: Region | null }>(endpoint, {
          method: "POST",
          signal: ctl.signal,
          body: JSON.stringify({ mode: "region", city: area.city, district: area.district }),
        });
        if (!ctl.signal.aborted && data.region) setRegion(data.region);
      } catch {
        /* The browser map can still verify candidate locations directly. */
      } finally {
        clearTimeout(geometryTimer);
      }
    }
    void resolve();
    return () => {
      ctl.abort();
      clearTimeout(geometryTimer);
    };
  }, [endpoint, lookup]);

  useEffect(() => {
    if (!runtime || !value) return;
    const ctl = new AbortController();
    void convertBaiduPoint(shopId, value, value.crs, "bd09ll", ctl.signal)
      .then(point => {
        if (!ctl.signal.aborted && !revision.current) setDraft({ point, kind: "saved", name: value.label, address });
      })
      .catch(() => {
        if (!ctl.signal.aborted && !revision.current) setNotice("已保存入口预览暂时不可用，可重新搜索或使用其他标注方式。");
      });
    return () => ctl.abort();
  }, [runtime, shopId, value, address]);

  useEffect(() => {
    if (!runtime || !city) return;
    const ctl = new AbortController();
    const allow = () => !ctl.signal.aborted && ((camera.current === "initial" && device.status === "unavailable") || camera.current === "city");
    if (region && allow()) {
      void convertBaiduPoint(shopId, region.center, "wgs84", "bd09ll", ctl.signal)
        .then(point => { if (allow()) runtime.map.centerAndZoom(new runtime.sdk.Point(point.lng, point.lat), region.zoom); })
        .catch(() => { if (allow()) runtime.map.centerAndZoom(city, 11); });
    } else if (allow()) runtime.map.centerAndZoom(city, 11);
    return () => ctl.abort();
  }, [runtime, region, city, shopId, device.status]);

  const devicePoint = device.position;
  useEffect(() => {
    if (!runtime || !devicePoint) return;
    const { map, sdk } = runtime;
    const ctl = new AbortController();
    let marker: InstanceType<BaiduMapSdk["Marker"]> | undefined;
    void convertBaiduPoint(shopId, devicePoint, "wgs84", "bd09ll", ctl.signal)
      .then(async point => {
        if (ctl.signal.aborted) return;
        const at = new sdk.Point(point.lng, point.lat);
        const size = new sdk.Size(30, 30);
        const icon = new sdk.Icon(dotUrl, size, { anchor: new sdk.Size(15, 15) });
        marker = new sdk.Marker(at, { icon, title: "设备当前位置", enableClicking: false });
        map.addOverlay(marker);
        if (camera.current === "device" || camera.current === "initial") {
          camera.current = "located";
          map.centerAndZoom(at, deviceZoom(devicePoint.accuracy));
        }
        // An unregistered store can search in the device's actual city. A registered or
        // deliberately chosen search region is independent of the device coordinates.
        if (!areaChosen.current && !activeLookup.current.city && !activeLookup.current.district) {
          const place = await mapAddress(sdk, at, ctl.signal);
          if (place && !ctl.signal.aborted && !areaChosen.current) setLookup(place);
        }
      })
      .catch(() => {
        if (!ctl.signal.aborted && (camera.current === "initial" || camera.current === "device")) {
          setNotice("暂时无法显示设备位置，仍可按城市搜索。");
          if (activeLookup.current.city) map.centerAndZoom(activeLookup.current.city, 11);
        }
      });
    return () => { ctl.abort(); if (marker) map.removeOverlay(marker); };
  }, [runtime, devicePoint, shopId]);

  useEffect(() => {
    if (!runtime || !draft) return;
    const { map, sdk } = runtime;
    const p = new sdk.Point(draft.point.lng, draft.point.lat);
    const marker = new sdk.Marker(p, { title: draft.name, enableDragging: true });
    map.addOverlay(marker);
    marker.enableDragging();
    if (draft.kind !== "saved" || camera.current === "saved") map.centerAndZoom(p, Math.max(18, map.getZoom()));
    const move = () => pointCallback.current(marker.getPosition());
    marker.addEventListener("dragend", move);
    return () => {
      marker.removeEventListener("dragend", move);
      map.removeOverlay(marker);
    };
  }, [runtime, draft]);

  function updateArea(scope: Scope) {
    search.current?.clearRows();
    regionRequest.current?.abort();
    invalidate();
    areaChosen.current = true;
    camera.current = "city";
    setAreaMessage("");
    setRegion(null);
    setResolved(null);
    setLookup(scope);
  }
  function pick(row: PlaceRow) {
    if (!row.point || !row.uid) return;
    invalidate();
    setSearching(false);
    const landmark = isLandmark(row, shopName);
    setDraft({
      point: row.point, name: row.name, address: row.address || [row.city, row.district].filter(Boolean).join(" · "),
      uid: row.uid, kind: landmark ? "landmark" : "venue",
      verifiedScope: Boolean(city && matchesScope({ city: row.city }, { city })),
    });
    if (landmark) setNotice("请在地图上点选实际门口，或把标记拖到入口。");
  }
  async function confirm() {
    if (saving || !draft || (draft.kind !== "manual" && draft.kind !== "venue")) return;
    const ctl = new AbortController();
    ownerRequest.current?.abort();
    ownerRequest.current = ctl;
    const ticket = revision.current;
    setSaving(true);
    setNotice("");
    try {
      const point = await convertBaiduPoint(shopId, draft.point, "bd09ll", "gcj02", ctl.signal);
      if (ctl.signal.aborted || ticket !== revision.current) return;
      const pin: ShopMapPin = {
        ...point,
        label,
        source: "baidu",
        crs: "gcj02",
        ...(draft.kind === "venue" && draft.uid ? { providerPoiId: draft.uid } : {}),
      };
      const withinArea = region?.bbox && inside(region.bbox, pinToWgs84(pin));
      if (runtime && city && !withinArea && !draft.verifiedScope) {
        const location = await mapAddress(runtime.sdk, draft.point, ctl.signal);
        if (ctl.signal.aborted || ticket !== revision.current) return;
        if (!location || !matchesScope(location, { city })) {
          setNotice(location ? "该点与搜索城市不符，可切换城市或重新选点。" : "暂时无法核对入口所在城市，请稍后重试。");
          return;
        }
      }
      onSelect(pin);
    } catch (e) {
      if (!ctl.signal.aborted) setNotice(errorText(e));
    } finally {
      if (!ctl.signal.aborted && revision.current === ticket) setSaving(false);
    }
  }
  function relocate() {
    camera.current = "device";
    setNotice("");
    device.locate();
  }
  function toggleSearch(active: boolean) {
    setSearching(active);
    if (active) claimCamera();
    else search.current?.clearRows();
  }
  const confirmable = draft?.kind === "venue" || draft?.kind === "manual";
  return <PickerWorkspace
    dialogRef={dialog}
    shopName={shopName}
    onClose={onClose}
    cityLabel={scopeLabel(committedScope)}
    onCityChange={text => updateArea(readScope(text))}
    searching={searching}
    onSearchingChange={toggleSearch}
    onLocate={relocate}
    locateDisabled={!runtime || device.status === "locating"}
    onZoomIn={runtime ? () => { claimCamera(); runtime.map.setZoom(runtime.map.getZoom() + 1); } : undefined}
    onZoomOut={runtime ? () => { claimCamera(); runtime.map.setZoom(runtime.map.getZoom() - 1); } : undefined}
    search={<BaiduPlaceSearch ref={search} runtime={runtime} scope={{ city, district }}
      onEdit={invalidate} onPick={pick} onExpand={() => updateArea({ city })}/>}
    map={<div className={styles.mapWrap} data-testid="baidu-map">
      <div ref={canvas} tabIndex={0} aria-label="百度地图选点" className={styles.map}
        onPointerDownCapture={claimCamera} onWheelCapture={claimCamera} onKeyDownCapture={claimCamera} />
      {!runtime && <div role="status" className={ui.mapStatus}>
        {mapReadyError ? "百度地图未能加载，可使用其他标注方式。" : "正在加载百度地图…"}
      </div>}
      {runtime && <button data-map-center type="button" className={styles.centerButton}
        disabled={zoom < 16 || saving} onClick={() => manualPoint(runtime.map.getCenter())}>选取地图中心</button>}
    </div>}
    notice={notice || areaMessage || (!draft && !searching ? device.message : "")}
    tools={<button type="button" className={ui.fallback} onClick={onFallback}>其他标注方式</button>}
    title={draft?.kind === "saved" ? valueLabel : draft?.name || "请选择门店入口"}
    detail={draft?.address || (draft?.kind === "saved" ? draft.name : undefined)}
    canConfirm={Boolean(confirmable && !saving && !pendingArea)}
    onConfirm={() => void confirm()}
    confirmLabel={saving ? "正在核对入口…" : "确认门店入口"}
  />;
}
