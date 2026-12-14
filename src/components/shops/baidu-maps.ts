"use client";

import type { BaiduMapSdk } from "./baidu-picker-types";
import { shopRequest } from "./shop-admin";

type Point = { lat: number; lng: number };
let browserAk = "";
let sdkPromise: Promise<BaiduMapSdk> | undefined;
let sequence = 0;

export async function getBaiduBrowserAk(shopId: string, signal: AbortSignal): Promise<string | null> {
  const config = await shopRequest<{ baiduBrowserAk: string | null }>(
    "/api/merchant/shops/" + encodeURIComponent(shopId) + "/map-config", { signal },
  );
  signal.throwIfAborted();
  if (config.baiduBrowserAk) browserAk = config.baiduBrowserAk;
  return config.baiduBrowserAk;
}

export async function hasBaiduMaps(shopId: string, signal: AbortSignal): Promise<boolean> {
  return Boolean(await getBaiduBrowserAk(shopId, signal));
}

export function loadBaiduMaps(ak = browserAk): Promise<BaiduMapSdk> {
  const scope = window as unknown as { BMapGL?: BaiduMapSdk; [key: string]: unknown };
  if (!ak) return Promise.reject(new Error("当前门店未配置百度浏览器地图服务。"));
  if (scope.BMapGL?.LocalSearch && scope.BMapGL?.Map) return Promise.resolve(scope.BMapGL);
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise<BaiduMapSdk>((resolve, reject) => {
    const callback = "__b1BaiduMapReady" + ++sequence;
    const script = document.createElement("script");
    const fail = () => {
      cleanup();
      script.remove();
      reject(new Error("百度地图未能加载，请检查网络和当前站点的地图授权，或切换地图标注。"));
    };
    const timer = window.setTimeout(fail, 14000);
    const cleanup = () => {
      window.clearTimeout(timer);
      delete scope[callback];
      script.onerror = null;
    };
    scope[callback] = () => {
      const sdk = scope.BMapGL;
      if (!sdk?.LocalSearch || !sdk.Map) return fail();
      cleanup();
      resolve(sdk);
    };
    const url = new URL("https://api.map.baidu.com/api");
    url.search = new URLSearchParams({ v: "1.0", type: "webgl", ak, callback }).toString();
    script.async = true;
    script.referrerPolicy = "strict-origin-when-cross-origin";
    script.onerror = fail;
    script.src = url.href;
    document.head.append(script);
  }).catch((err: unknown) => {
    sdkPromise = undefined;
    throw err;
  });
  return sdkPromise;
}

export async function convertBaiduPoint(
  shopId: string,
  point: Point,
  from: "bd09ll" | "gcj02" | "wgs84",
  to: "bd09ll" | "gcj02",
  signal?: AbortSignal,
): Promise<Point> {
  if (from === to) return point;
  const response = await shopRequest<{ point: Point; crs: string }>(
    "/api/merchant/shops/" + encodeURIComponent(shopId) + "/map-pin", {
      method: "POST", signal, body: JSON.stringify({ mode: "convert", from, to, point: { lat: point.lat, lng: point.lng } }),
    },
  );
  if (response.crs !== to || !Number.isFinite(response.point?.lat) || !Number.isFinite(response.point?.lng)) {
    throw new Error("地图未返回可核对的坐标，请重试。");
  }
  return response.point;
}
