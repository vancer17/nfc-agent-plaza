"use client";

import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { MapPin, Search } from "lucide-react";
import type { BaiduMap, BaiduMapSdk, BaiduPoi } from "./baidu-picker-types";
import type { Scope, Position } from "./map-pin-region";
import styles from "./baidu-pin.module.css";

export interface PlaceRow {
  name: string;
  address: string;
  city: string;
  district: string;
  point?: Position;
  uid?: string;
  tag: string;
}
export interface PlaceSearchHandle {
  clear(): void;
  clearRows(): void;
}
type Mode = "suggest" | "submit";
type Runtime = { sdk: BaiduMapSdk; map: BaiduMap };
interface Props {
  ref?: Ref<PlaceSearchHandle>;
  runtime: Runtime | null;
  scope: Scope;
  onEdit(): void;
  onExpand(): void;
  onPick(row: PlaceRow): void;
}

const compact = (s: string) => s.replace(/[\s·•（）()]/gu, "").toLowerCase();
function sameCity(a: string, b: string) {
  return a.replace(/市$/u, "") === b.replace(/市$/u, "");
}

function rank(raw: BaiduPoi[], scope: Scope, term: string): PlaceRow[] {
  const seen = new Set<string>();
  const rows: PlaceRow[] = [];
  for (const item of raw) {
    const name = (item.name || item.title || "").trim();
    if (!name || (scope.city && item.city && !sameCity(item.city, scope.city))) continue;
    const point =
      item.point && Number.isFinite(item.point.lng) && Number.isFinite(item.point.lat)
        ? { lng: item.point.lng, lat: item.point.lat }
        : undefined;
    const uid = item.uid?.trim();
    const key = uid || JSON.stringify([name, item.address || "", point]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      name,
      city: item.city || "",
      district: item.district || "",
      address: item.address || "",
      uid,
      point,
      tag: Array.isArray(item.tag) ? item.tag.join(" · ") : item.tag || "",
    });
  }
  function relevance(row: PlaceRow) {
    const name = compact(row.name),
      keyword = compact(term);
    const inArea =
      scope.district && (row.district === scope.district || row.address.includes(scope.district));
    return (
      (row.point && row.uid ? 100 : 0) +
      (inArea ? 8 : 0) +
      (name === keyword ? 6 : name.includes(keyword) ? 3 : 0)
    );
  }
  return rows.sort((a, b) => relevance(b) - relevance(a));
}

export function isLandmark(row: PlaceRow, shopName: string) {
  if (compact(shopName) === compact(row.name)) return false;
  return /行政|政府|机关|小区|住宅区|公园|镇政府|地铁站|公交站|银行|邮政储蓄|农业农村局|办公楼|派出所|街道办/.test(
    row.tag + row.name,
  );
}

export function BaiduPlaceSearch({ ref, runtime, scope, ...events }: Props) {
  const id = useId();
  const liveEvents = useRef(events);
  useLayoutEffect(() => {
    liveEvents.current = events;
  });
  const keyword = useRef("");
  const [text, setText] = useState("");
  const [rows, setRows] = useState<PlaceRow[]>([]);
  const [active, setActive] = useState(-1);
  const [message, setMessage] = useState("");
  const actions = useRef<{ run(term: string, mode: Mode): void; cancel(): void } | null>(null);
  const [empty, setEmpty] = useState(false);
  const queued = useRef<Mode>("suggest");
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const { city, district } = scope;

  function clearRows() {
    setEmpty(false);
    actions.current?.cancel();
    setRows([]);
    setActive(-1);
    setMessage("");
  }
  function submit(term: string) {
    clearRows();
    liveEvents.current.onEdit();
    keyword.current = term;
    queued.current = "submit";
    setText(term);
    if (!term.trim()) {
      input.current?.focus();
      return;
    }
    if (!city) {
      setMessage("请先填写门店所在城市。");
      return;
    }
    if (!actions.current) {
      setMessage("地图服务尚未就绪，请稍后再试。");
      return;
    }
    actions.current.run(term.trim(), "submit");
  }
  useImperativeHandle(ref, () => ({
    clearRows,
    clear() { clearRows(); keyword.current = ""; setText(""); },
  }));

  useEffect(() => {
    if (!runtime || !city) return;
    const { sdk, map } = runtime;
    let disposed = false,
      sequence = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let suggestFor: string | null = null;
    let retriedInitialRegion = false;
    let control: import("@baidumap/jsapi-ui-kit").PlaceAutocomplete | undefined;
    const localScope = { city, district };
    const clearRequest = () => {
      sequence++;
      clearTimeout(timer);
      clearTimeout(timeout);
      suggestFor = null;
    };
    const show = (raw: BaiduPoi[], term: string, mode: Mode) => {
      clearTimeout(timeout);
      const list = rank(raw, localScope, term);
      setEmpty(!list.some(row => row.point && row.uid));
      setRows(list);
      setActive(-1);
      setMessage(
        list.length
          ? ""
          : mode === "submit"
            ? "所选区域未找到匹配地点，可改搜附近地标或在地图上标入口。"
            : "按回车搜索更多地点。",
      );
    };
    function run(term: string, mode: Mode) {
      clearRequest();
      const request = sequence;
      setRows([]);
      setEmpty(false);
      setActive(-1);
      if (!term) {
        setMessage("");
        return;
      }
      setMessage("正在查找地点…");
      timeout = setTimeout(() => {
        if (disposed || request !== sequence) return;
        clearRequest();
        setMessage("百度地点服务暂未响应，请重试或使用其他标注方式。");
      }, 9500);
      if (mode === "suggest") {
        timer = setTimeout(() => {
          if (disposed || request !== sequence) return;
          suggestFor = term;
          control?.search(term);
        }, 300);
        return;
      }
      const search = new sdk.LocalSearch(city, {
        pageCapacity: 20,
        onSearchComplete(result) {
          if (disposed || request !== sequence) return;
          clearTimeout(timeout);
          const status = search.getStatus();
          if (status !== 0 && status !== 2) {
            setMessage("百度地点搜索暂时不可用，请重试或使用其他标注方式。");
            return;
          }
          const list = Array.isArray(result) ? result[0] : result;
          const count = list?.getCurrentNumPois?.() || 0;
          const raw: BaiduPoi[] = [];
          for (let i = 0; i < count; i++) {
            const poi = list.getPoi(i);
            if (poi) raw.push(poi);
          }
          show(raw, term, "submit");
        },
      });
      try {
        search.search(term);
      } catch {
        clearRequest();
        setMessage("百度地点搜索暂时不可用。");
      }
    }
    actions.current = { run, cancel: clearRequest };
    void import("@baidumap/jsapi-ui-kit")
      .then(({ PlaceAutocomplete }) => {
        if (disposed) return;
        // The official component supplies the suggestions. A single React list presents them
        // with explicit POI/keyword actions and escapes all remote text.
        control = new PlaceAutocomplete(document.createElement("div"), {
          map: map as ConstructorParameters<typeof PlaceAutocomplete>[1]["map"],
          location: city,
          citylimit: true,
          showSuggestion: false,
          suggestionCount: 12,
        });
        control.on("suggest", (items: unknown) => {
          const term = suggestFor;
          if (disposed || !term) return;
          const raw: BaiduPoi[] = Array.isArray(items) ? items : [];
          const onlyOtherCities =
            raw.some((p) => p.city) && raw.every((p) => !p.city || !sameCity(p.city, city));
          if (onlyOtherCities && !retriedInitialRegion) {
            // The SDK resolves its city asynchronously when a new control is constructed.
            retriedInitialRegion = true;
            timer = setTimeout(() => {
              if (!disposed && suggestFor === term) control?.search(term);
            }, 500);
            return;
          }
          suggestFor = null;
          show(raw, term, "suggest");
        });
        if (!sequence && keyword.current.trim()) run(keyword.current.trim(), queued.current);
        else if (suggestFor && control) control.search(suggestFor);
      })
      .catch(() => {
        if (!disposed) setMessage("输入联想暂时不可用，可按回车搜索。");
      });
    return () => {
      disposed = true;
      clearRequest();
      control?.destroy();
      actions.current = null;
    };
  }, [runtime, city, district]);

  function edit(term: string, suggest: boolean) {
    clearRows();
    events.onEdit();
    keyword.current = term;
    setText(term);
    queued.current = "suggest";
    if (suggest && term.trim()) {
      if (actions.current) actions.current.run(term.trim(), "suggest");
      else if (!city) setMessage("请选择搜索城市。");
      else setMessage("正在加载地图服务…");
    }
  }
  function choose(row: PlaceRow) {
    if (!row.uid || !row.point) {
      submit(row.name);
      return;
    }
    clearRows();
    queued.current = "suggest";
    keyword.current = row.name;
    setText(row.name);
    input.current?.blur();
    events.onPick(row);
  }
  return (
    <div className={styles.search}>
      <div className={styles.inputRow}>
        <input
          ref={input}
          aria-label="搜索门店或地标"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={id}
          aria-activedescendant={active >= 0 ? id + "-" + active : undefined}
          placeholder="搜索地点、地址或附近地标"
          value={text}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(e) => {
            composing.current = false;
            edit(e.currentTarget.value, true);
          }}
          onChange={(e) => edit(e.target.value, !composing.current)}
          onKeyDown={(e) => {
            if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length) {
              e.preventDefault();
              const next =
                e.key === "ArrowDown"
                  ? (active + 1) % rows.length
                  : active <= 0
                    ? rows.length - 1
                    : active - 1;
              setActive(next);
              document.getElementById(id + "-" + next)?.scrollIntoView({ block: "nearest" });
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (active >= 0 && rows[active]) choose(rows[active]);
              else submit(text);
            } else if (e.key === "Escape" && rows.length) {
              e.preventDefault();
              e.stopPropagation();
              clearRows();
            }
          }}
        />
        <button aria-label="搜索" title="搜索" type="button" onClick={() => submit(text)}>
          <Search size={18} aria-hidden />
        </button>
      </div>
      {rows.length > 0 && (
        <div role="listbox" id={id} aria-label="百度地点候选" className={styles.results}>
          {rows.map((row, index) => {
            const venue = Boolean(row.uid && row.point);
            const first = index === 0 || Boolean(rows[index - 1].uid && rows[index - 1].point) !== venue;
            return (
              <div key={row.uid || row.name + "-" + index}>
                {first && <div className={styles.group}>{venue ? "匹配地点" : "搜索关键词"}</div>}
                <button
                  type="button"
                  id={id + "-" + index}
                  role="option"
                  aria-selected={index === active}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(row)}
                >
                  <span className={styles.resultIcon}>{venue ? <MapPin size={17}/> : <Search size={17}/>}</span>
                  <span><strong>{venue ? row.name : "搜索“" + row.name + "”"}</strong>
                  {venue && (
                    <small>{[row.city, row.district].filter(part => part && !row.address.includes(part)).concat(row.address || []).join(" · ")}</small>
                  )}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {empty && district && <button className={styles.expand} type="button" onClick={() => {
        clearRows();
        queued.current = "submit";
        events.onExpand();
      }}>扩大到全市</button>}
    </div>
  );
}
