/** 备用地图的地点检索，加载 Leaflet 控件时保留已输入的关键词和焦点。 */
"use client";

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { flushSync } from "react-dom";
import type { Map as LeafletMap } from "leaflet";
import { type MapPinCandidate, pinToWgs84 } from "@/domain/shop-map";
import { errorText, shopRequest } from "./shop-admin";
import "leaflet-control-geocoder/style.css";
import styles from "./geo-search-box.module.css";

type Position = { lat: number; lng: number };
type Hint = { name: string; address?: string; category?: string };
interface ResponseData {
  candidates: MapPinCandidate[];
  suggestions?: Hint[];
  manualSearchOnly?: boolean;
  needsCity?: boolean;
  provider?: "amap" | "tencent" | "osm";
  coverageLimited?: boolean;
}
export interface SearchStatus {
  state: "idle" | "loading" | "empty" | "error" | "results" | "manual";
  query: string;
  message?: string;
}
export interface GeoSearchBoxHandle {
  search: (query: string) => void;
  clear: () => void;
}
interface Props {
  ref?: Ref<GeoSearchBoxHandle>;
  map: LeafletMap | null;
  shopId: string;
  city: string;
  district?: string;
  focus?: Position | null;
  needsCity?: boolean;
  onInputChange: (query: string) => void;
  onSelect: (candidate: MapPinCandidate) => void;
  onStatus: (status: SearchStatus) => void;
}

/** 为备用地图的空结果补充数据覆盖说明，避免把未收录误报成确定不存在。 */
function emptyResultMessage(coverageLimited?: boolean) {
  return coverageLimited
    ? "备用地图收录有限，未找到匹配地点，可改搜附近地标或直接在地图上选点。"
    : undefined;
}

export function GeoSearchBox({ ref, ...props }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  const query = useRef("");
  const repeat = useRef(false);
  const actions = useRef<GeoSearchBoxHandle | null>(null);
  const [controlReady, setControlReady] = useState(false);
  const [fallbackResult, setFallbackResult] = useState<{ scope: string; hits: MapPinCandidate[] } | null>(
    null,
  );
  const fallbackInput = useRef<HTMLInputElement>(null);
  const fallbackSubmitted = useRef(false);
  const fallbackRequest = useRef<AbortController | null>(null);
  const { map, city, district, shopId } = props;

  const scope = JSON.stringify([shopId, city, district]);
  const fallbackHits = fallbackResult?.scope === scope ? fallbackResult.hits : [];
  useLayoutEffect(() => {
    current.current = props;
  });
  function clear() {
    fallbackRequest.current?.abort();
    setFallbackResult(null);
    actions.current?.clear();
  }
  useLayoutEffect(() => {
    repeat.current = Boolean(query.current.trim());
    fallbackRequest.current?.abort();
    actions.current?.clear();
  }, [scope]);

  async function request(term: string, mode: "suggest" | "search", signal?: AbortSignal) {
    const { shopId, city, district, focus, needsCity } = current.current;
    if (!term.trim()) return { candidates: [] } as ResponseData;
    if (needsCity) return { candidates: [], needsCity: true } as ResponseData;
    return shopRequest<ResponseData>("/api/merchant/shops/" + encodeURIComponent(shopId) + "/map-pin", {
      method: "POST",
      signal,
      body: JSON.stringify({ mode, query: term, city, district, focus: focus ?? undefined }),
    });
  }

  // The ordinary search button still works if the interactive map/control cannot load.
  async function fallbackSearch(term: string) {
    clear();
    fallbackSubmitted.current = true;
    query.current = term;
    if (fallbackInput.current) fallbackInput.current.value = term;
    current.current.onInputChange(term);
    if (!term.trim()) return;
    const controller = new AbortController();
    fallbackRequest.current = controller;
    current.current.onStatus({ state: "loading", query: term });
    try {
      const result = await request(term, "search", controller.signal);
      if (controller.signal.aborted) return;
      if (result.needsCity) {
        current.current.onStatus({
          state: "error",
          query: term,
          message: "请选择搜索城市，以区分同名地点和区县。",
        });
        return;
      }
      setFallbackResult({ scope, hits: result.candidates });
      const rows = result.candidates.length > 0;
      current.current.onStatus({
        state: rows ? "results" : "empty",
        query: term,
        ...(!rows ? { message: emptyResultMessage(result.coverageLimited) } : {}),
      });
    } catch (error) {
      if (!controller.signal.aborted)
        current.current.onStatus({ state: "error", query: term, message: errorText(error) });
    } finally {
      if (fallbackRequest.current === controller) fallbackRequest.current = null;
    }
  }
  function search(term: string) {
    if (actions.current) actions.current.search(term);
    else void fallbackSearch(term);
  }
  useImperativeHandle(ref, () => ({ search, clear }));

  useEffect(() => {
    if (!map || !host.current) return;
    const slot = host.current;
    let disposed = false;
    let manualSearchOnly = false;
    let teardown: (() => void) | undefined;
    void Promise.all([import("leaflet"), import("leaflet-control-geocoder")])
      .then(([L, plugin]) => {
        if (disposed) return;
        let lastLookupTerm = "";
        let repeatTimer: ReturnType<typeof setTimeout> | undefined;
        let buttonMode: "search" | "suggest" = "search";
        const lookup = async (term: string, mode: "suggest" | "search", signal?: AbortSignal) => {
          lastLookupTerm = term;
          if (mode === "search") current.current.onInputChange(term);
          current.current.onStatus({ state: "loading", query: term });
          const response = await request(term.trim(), mode, signal);
          signal?.throwIfAborted();
          if (disposed) return [];
          if (response.needsCity) {
            current.current.onStatus({
              state: "error",
              query: term,
              message: "请选择搜索城市，以区分同名地点和区县。",
            });
            return [];
          }
          if (mode === "suggest" && response.manualSearchOnly) {
            manualSearchOnly = true;
            current.current.onStatus({ state: "manual", query: term });
            throw new plugin.geocoders.SuggestUnsupportedError("当前数据源使用手动搜索");
          }
          const hits = response.candidates.map((candidate) => ({
            name: candidate.pin.label,
            details: [candidate.category, candidate.address],
            at: pinToWgs84(candidate.pin),
            properties: { candidate },
          }));
          const hints = (response.suggestions ?? []).map((hint) => ({
            name: hint.name,
            details: [hint.category, hint.address],
            at: null,
            properties: { hint: hint.name },
          }));
          const rows = [...hits, ...hints];
          current.current.onStatus({
            state: rows.length ? "results" : mode === "search" ? "empty" : "idle",
            query: term,
            ...(!rows.length && mode === "search"
              ? { message: emptyResultMessage(response.coverageLimited) }
              : {}),
          });
          return rows.map((row) => {
            // Text-only hints navigate to another search. Their layout anchor never becomes a shop pin.
            const center = row.at ? L.latLng(row.at.lat, row.at.lng) : map.getCenter();
            const name = document.createElement("strong"),
              detail = document.createElement("small");
            name.textContent = row.name;
            detail.textContent = row.details.filter(Boolean).join(" · ");
            return {
              name: row.name,
              center,
              bbox: L.latLngBounds(center, center),
              html: name.outerHTML + detail.outerHTML,
              properties: row.properties,
            };
          });
        };
        const control = new plugin.Geocoder({
          collapsed: false,
          showUniqueResult: false,
          defaultMarkGeocode: false,
          showResultIcons: false,
          query: query.current,
          queryMinLength: 1,
          suggestMinLength: 1,
          suggestTimeout: 350,
          placeholder: "搜索地点、地址或附近地标",
          inputLabel: "搜索门店或地标",
          iconLabel: "搜索",
          errorMessage: "",
          geocoder: {
            geocode: (term, ctx) => lookup(term, buttonMode, ctx?.signal),
            suggest: (term, ctx) => lookup(term, "suggest", ctx?.signal),
          },
        });
        // Host the Leaflet control in the existing dialog toolbar, using the real picker map.
        control.addTo(map);
        const node = control.getContainer()!;
        slot.append(node);
        const input = node.querySelector("input")!,
          submit = node.querySelector("button")!;
        input.maxLength = 200;
        submit.textContent = "搜索";
        const reset = () => {
          clearTimeout(repeatTimer);
          control.onRemove(map); // abort the request and any scheduled suggestion
          control.removeThrobberClass();
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        };
        const commit = (term: string) => {
          query.current = term;
          control.setQuery(term);
          submit.click();
        };
        actions.current = { clear: reset, search: commit };
        const resume = fallbackSubmitted.current;
        fallbackSubmitted.current = false;
        fallbackRequest.current?.abort();

        const edited = (event: Event) => {
          reset();
          query.current = input.value;
          current.current.onInputChange(input.value);
          current.current.onStatus({
            state: manualSearchOnly && input.value.trim() ? "manual" : "idle",
            query: input.value,
          });
          if ((event as InputEvent).isComposing) {
            event.stopImmediatePropagation();
            return;
          }
          // 插件会去掉与上次检索完全相同的联想词。但这可能是用户改词后重新输入的内容，
          // 旧候选已经被清除，此时经同一控件重新提交联想，仍沿用其取消及列表逻辑。
          if (!manualSearchOnly && input.value.trim() && input.value === lastLookupTerm) {
            repeatTimer = setTimeout(() => {
              buttonMode = "suggest";
              try {
                submit.click();
              } finally {
                buttonMode = "search";
              }
            }, 350);
          }
        };
        input.addEventListener("input", edited, true);
        submit.addEventListener("click", reset, true);
        if (repeat.current || resume) {
          repeat.current = false;
          commit(query.current);
        } else if (query.current.trim() && fallbackInput.current) {
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        if (fallbackInput.current && document.activeElement === fallbackInput.current) input.focus();
        flushSync(
          /** 与 Leaflet 插入新搜索框同步移除临时框，避免交接后的输入仍落在旧框里。 */
          (): void => setControlReady(true),
        );
        input.addEventListener(
          "keydown",
          (e) => {
            if (
              e.key === "Enter" &&
              !e.isComposing &&
              e.keyCode !== 229 &&
              !input.hasAttribute("aria-activedescendant")
            )
              reset();
          },
          true,
        );
        control.on("markgeocode", ({ geocode }) => {
          const item = geocode.properties as { candidate?: MapPinCandidate; hint?: string };
          if (item.candidate) {
            reset();
            current.current.onSelect(item.candidate);
          } else if (item.hint) {
            const term = item.hint;
            queueMicrotask(() => {
              if (!disposed) commit(term);
            });
          }
        });
        const reportError = ({ input: term, error }: { input: string; error: unknown }) => {
          if (!disposed) current.current.onStatus({ state: "error", query: term, message: errorText(error) });
        };
        control.on("errorgeocode", reportError).on("errorsuggest", reportError);
        teardown = () => {
          clearTimeout(repeatTimer);
          actions.current = null;
          control.remove();
          control.off();
        };
      })
      .catch(() => {
        if (!disposed) setControlReady(false);
      });
    return () => {
      disposed = true;
      teardown?.();
    };
  }, [map, scope]);

  useEffect(() => () => fallbackRequest.current?.abort(), []);

  return (
    <div className={styles.box}>
      <div ref={host} />
      {(!map || !controlReady) && (
        <div className={styles.fallback}>
          <input
            ref={fallbackInput}
            type="search"
            aria-label="搜索门店或地标"
            defaultValue=""
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={fallbackHits.length > 0}
            aria-controls="open-map-place-options"
            placeholder="搜索地点、地址或附近地标"
            maxLength={200}
            onInput={(e) => {
              clear();
              fallbackSubmitted.current = false;
              query.current = e.currentTarget.value;
              props.onInputChange(query.current);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void fallbackSearch(e.currentTarget.value);
              }
            }}
          />
          <button
            type="button"
            className="b-button-secondary"
            onClick={() => void fallbackSearch(query.current)}
          >
            搜索
          </button>
          {fallbackHits.length > 0 && (
            <ul role="listbox" id="open-map-place-options" aria-label="匹配地点">
              {fallbackHits.map((hit, i) => (
                <li role="presentation" key={hit.id ?? i}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    onClick={() => {
                      clear();
                      props.onSelect(hit);
                    }}
                  >
                    <strong>{hit.pin.label}</strong>
                    <small>{[hit.category, hit.address].filter(Boolean).join(" · ")}</small>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
