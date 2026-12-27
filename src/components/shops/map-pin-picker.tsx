/** 备用底图提供同一套入口标注流程；设备蓝点只用于定位视野。 */
"use client";

import { useEffect, useRef, useState } from "react";
import type { Map as LeafletMap } from "leaflet";
import { pinToWgs84, type MapPinCandidate, type ShopMapPin } from "@/domain/shop-map";
import { GeoSearchBox, type GeoSearchBoxHandle, type SearchStatus } from "./geo-search-box";
import { deviceZoom, usePickerDevice } from "./map-picker-device";
import { inside, needsAreaLookup, readScope, scopeLabel, type Region, type Scope } from "./map-pin-region";
import { PickerWorkspace } from "./picker-workspace";
import { PinMap } from "./pin-map";
import { shopRequest } from "./shop-admin";
import styles from "./map-pin.module.css";

const idle: SearchStatus = { state: "idle", query: "" };

interface Mark {
  pin: ShopMapPin;
  kind: "saved" | "landmark" | "venue" | "manual";
  address?: string;
}

interface Props {
  shopId: string;
  shopName: string;
  address: string;
  value?: ShopMapPin | null;
  valueLabel?: string;
  onSelect(pin: ShopMapPin): void;
  onClose(): void;
}

export function MapPinPicker({
  shopId,
  shopName,
  address,
  value,
  valueLabel = "已保存入口",
  onSelect,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const geocoder = useRef<GeoSearchBoxHandle>(null);
  const pointCheck = useRef<AbortController | null>(null);
  const areaRequest = useRef<AbortController | null>(null);
  const reverseRequest = useRef<AbortController | null>(null);
  const areaChosen = useRef(false);
  // 异步区域与设备位置回执只在初始视野或用户明确回到该位置时调整相机。
  const camera = useRef<"auto" | "device" | "region" | "user">(value ? "user" : "auto");
  const [scope, setScope] = useState(() => readScope(address, true));
  const [region, setRegion] = useState<Region | null>(null);
  const [scopeNotice, setScopeNotice] = useState("");
  const [map, setMap] = useState<LeafletMap | null>(null);
  const [mark, setMark] = useState<Mark | null>(value ? { kind: "saved", pin: value } : null);
  const [searching, setSearching] = useState(false);
  const [status, setStatus] = useState<SearchStatus>(idle);
  const [notice, setNotice] = useState("");
  const [checking, setChecking] = useState(false);
  const [rawCoords, setRawCoords] = useState("");
  const [coordCrs, setCoordCrs] = useState<ShopMapPin["crs"]>("wgs84");
  const device = usePickerDevice(!value);
  const endpoint = "/api/merchant/shops/" + encodeURIComponent(shopId) + "/map-pin";
  const label = (shopName.trim() || "门店") + "入口";

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => {
      node?.close();
      pointCheck.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!scope.city && !scope.district) return;
    const abort = new AbortController();
    areaRequest.current = abort;
    const timeout = setTimeout(() => abort.abort(), 8000);
    async function lookup() {
      if (needsAreaLookup(scope)) {
        const found = await shopRequest<Scope & { needsCity?: boolean }>(endpoint, {
          method: "POST",
          signal: abort.signal,
          body: JSON.stringify({ mode: "area", ...scope }),
        });
        if (abort.signal.aborted) return;
        if (found.needsCity || !found.city) setScopeNotice("请补充城市，以区分同名区县。");
        else setScope({ city: found.city, district: found.district });
        return;
      }
      const found = await shopRequest<{ region: Region | null }>(endpoint, {
        method: "POST",
        signal: abort.signal,
        body: JSON.stringify({ mode: "region", city: scope.city, district: scope.district }),
      });
      if (!abort.signal.aborted && found.region) setRegion(found.region);
    }
    void lookup()
      .catch(() => {
        if (!abort.signal.aborted && needsAreaLookup(scope)) setScopeNotice("请补充门店所在城市。");
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      abort.abort();
      clearTimeout(timeout);
    };
  }, [endpoint, scope]);

  useEffect(() => {
    const at = device.position;
    if (!at || scope.city || scope.district || areaChosen.current) return;
    const { lat, lng } = at;
    const abort = new AbortController();
    reverseRequest.current = abort;
    const timeout = setTimeout(() => abort.abort(), 6500);
    /** 地址未写明城市时根据设备坐标补全搜索范围，用户手动选择后不再回填。 */
    async function lookupArea() {
      try {
        const found = await shopRequest<{ area: Scope | null }>(endpoint, {
          method: "POST",
          signal: abort.signal,
          body: JSON.stringify({ mode: "reverse", point: { lat, lng } }),
        });
        if (abort.signal.aborted || areaChosen.current) return;
        if (found.area?.city || found.area?.district) setScope(found.area);
      } catch {
        // 设备反查失败时仍由经营者手动选择城市。
      } finally {
        clearTimeout(timeout);
        if (reverseRequest.current === abort) reverseRequest.current = null;
      }
    }
    void lookupArea();
    return () => {
      clearTimeout(timeout);
      abort.abort();
      if (reverseRequest.current === abort) reverseRequest.current = null;
    };
  }, [device.position, endpoint, scope.city, scope.district]);

  useEffect(() => {
    if (!map) return;
    const at = device.position;
    if (at && (camera.current === "auto" || camera.current === "device")) {
      camera.current = "device";
      map.setView([at.lat, at.lng], deviceZoom(at.accuracy), { animate: false });
    } else if (region && (camera.current === "region" || camera.current === "auto")) {
      map.setView([region.center.lat, region.center.lng], region.zoom, { animate: false });
    }
  }, [map, device.position, region]);

  function cancelDraft() {
    camera.current = "user";
    pointCheck.current?.abort();
    pointCheck.current = null;
    setChecking(false);
    setMark(null);
    setNotice("");
    setStatus(idle);
  }

  function changeScope(text: string) {
    areaRequest.current?.abort();
    reverseRequest.current?.abort();
    areaChosen.current = true;
    geocoder.current?.clear();
    cancelDraft();
    setScopeNotice("");
    setRegion(null);
    setScope(readScope(text));
    camera.current = "region";
  }

  function updateSearching(active: boolean) {
    setSearching(active);
    if (active) camera.current = "user";
    else {
      geocoder.current?.clear();
      setStatus(idle);
    }
  }

  function locate() {
    camera.current = "device";
    if (device.position && map) {
      map.setView([device.position.lat, device.position.lng], deviceZoom(device.position.accuracy), {
        animate: false,
      });
    }
    device.locate();
  }

  function preview(next: Mark) {
    geocoder.current?.clear();
    cancelDraft();
    setSearching(false);
    if (region?.bbox && !inside(region.bbox, pinToWgs84(next.pin))) {
      setNotice("该点超出所选区域的地图范围，请核对城市或重新选点。");
      return;
    }
    setMark(next);
    if (next.kind === "landmark") setNotice("已定位地标。请点选实际门口，或将图钉拖到门口。");
  }

  function selectCandidate(item: MapPinCandidate) {
    preview({ pin: item.pin, kind: item.kind === "landmark" ? "landmark" : "venue", address: item.address });
  }

  function fromCoordinates() {
    const parts = rawCoords.trim().split(/[,，\s]+/u);
    const [lng, lat] = parts.map(Number);
    if (
      parts.length !== 2 ||
      parts.some((p) => !p) ||
      !Number.isFinite(lng) ||
      !Number.isFinite(lat) ||
      Math.abs(lng) > 180 ||
      Math.abs(lat) > 90
    ) {
      setNotice("请输入有效的经度、纬度。");
      return;
    }
    preview({ kind: "manual", pin: { lng, lat, crs: coordCrs, source: "manual", label } });
  }

  const canConfirm = !!mark && (mark.kind === "venue" || mark.kind === "manual") && !checking;
  async function confirm() {
    if (!mark || !canConfirm || (pointCheck.current && !pointCheck.current.signal.aborted)) return;
    const point = pinToWgs84(mark.pin);
    if (region?.bbox && !inside(region.bbox, point)) {
      setNotice("该点超出所选区域的地图范围，请核对城市或重新选点。");
      return;
    }
    // 个别区域没有边界框。候选经过检索服务的区域筛选，手动选点用逆地址再核对一次。
    if (mark.kind === "manual" && region && !region.bbox) {
      const abort = new AbortController();
      pointCheck.current = abort;
      setChecking(true);
      const timer = setTimeout(() => abort.abort(), 6500);
      try {
        const data = await shopRequest<{ region: Region | null; focusMatches?: boolean }>(endpoint, {
          method: "POST",
          signal: abort.signal,
          body: JSON.stringify({ mode: "region", city: scope.city, district: scope.district, focus: point }),
        });
        if (abort.signal.aborted) return;
        if (data.region && data.focusMatches === false) {
          setNotice("该点超出所选区域的地图范围，请核对城市或重新选点。");
          return;
        }
      } catch {
        if (pointCheck.current === abort) setNotice("暂时无法核对入口所在区域，请重试。");
        return;
      } finally {
        clearTimeout(timer);
        if (pointCheck.current === abort) {
          pointCheck.current = null;
          setChecking(false);
        }
      }
    }
    onSelect({ ...mark.pin, label });
  }

  const detail =
    mark?.kind === "saved"
      ? mark.pin.label
      : mark?.address ||
        (mark
          ? mark.pin.lng.toFixed(6) + ", " + mark.pin.lat.toFixed(6) + " · " + mark.pin.crs.toUpperCase()
          : "");
  const searchMessage =
    status.message ||
    (status.state === "empty"
      ? "未找到匹配地点，可改搜附近地标。"
      : status.state === "loading"
        ? "正在查找地点…"
        : status.state === "manual"
          ? "输入完成后按回车或点「搜索」。"
          : "");
  const tools = (
    <details>
      <summary>输入已有坐标</summary>
      <div className={styles.coords}>
        <input
          aria-label="经度、纬度"
          placeholder="经度, 纬度"
          value={rawCoords}
          onChange={(event) => {
            cancelDraft();
            setRawCoords(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              fromCoordinates();
            }
          }}
        />
        <select
          aria-label="输入坐标系"
          value={coordCrs}
          onChange={(event) => {
            cancelDraft();
            setCoordCrs(event.target.value as ShopMapPin["crs"]);
          }}
        >
          <option value="wgs84">GPS / OSM</option>
          <option value="gcj02">高德 / 腾讯</option>
        </select>
        <button type="button" className="b-button-secondary" onClick={fromCoordinates}>
          查看位置
        </button>
      </div>
    </details>
  );
  const unresolvedArea = needsAreaLookup(scope);
  const hasScope = Boolean(scope.city || scope.district);
  const focus =
    region?.center ||
    (!hasScope && device.position ? { lat: device.position.lat, lng: device.position.lng } : undefined);
  const search = (
    <>
      <GeoSearchBox
        ref={geocoder}
        map={map}
        shopId={shopId}
        city={unresolvedArea ? "" : scope.city}
        district={scope.district}
        focus={focus}
        needsCity={unresolvedArea || (!hasScope && !focus)}
        onInputChange={() => {
          cancelDraft();
          setSearching(true);
        }}
        onSelect={selectCandidate}
        onStatus={setStatus}
      />
      {searchMessage && (
        <p role="status" className={styles.notice}>
          {searchMessage}
        </p>
      )}
      {status.state === "empty" && scope.city && scope.district && (
        <button className={styles.deviceButton} type="button" onClick={() => changeScope(scope.city)}>
          扩大到全市
        </button>
      )}
    </>
  );
  return (
    <PickerWorkspace
      dialogRef={dialog}
      onClose={onClose}
      shopName={shopName}
      cityLabel={scopeLabel(scope)}
      onCityChange={changeScope}
      searching={searching}
      onSearchingChange={updateSearching}
      search={search}
      map={
        <PinMap
          pin={mark?.pin}
          name={mark?.pin.label || label}
          device={device.position}
          onMapReady={setMap}
          onNavigate={() => {
            camera.current = "user";
          }}
          onPick={(point) =>
            preview({ kind: "manual", pin: { ...point, crs: "wgs84", source: "manual", label } })
          }
        />
      }
      tools={tools}
      onLocate={locate}
      onZoomIn={() => {
        camera.current = "user";
        map?.zoomIn();
      }}
      onZoomOut={() => {
        camera.current = "user";
        map?.zoomOut();
      }}
      title={mark?.kind === "saved" ? valueLabel : mark?.pin.label || "请选择门店或点选实际入口"}
      detail={detail}
      canConfirm={canConfirm}
      onConfirm={() => void confirm()}
      notice={notice || scopeNotice || (!searching && !mark ? device.message : "")}
    />
  );
}
