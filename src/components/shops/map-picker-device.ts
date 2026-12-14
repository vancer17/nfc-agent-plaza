/** 设备定位仅供地图显示，入口须由经营者另外确认。 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type DevicePosition = { lat: number; lng: number; accuracy: number };
type Status = "idle" | "locating" | "ready" | "unavailable";

/** 粗略的网络定位显示街区或城市视野，GPS 精度足够时才显示街道。 */
export function deviceZoom(accuracy: number) {
  if (accuracy <= 80) return 17;
  if (accuracy <= 500) return 15;
  if (accuracy <= 3000) return 13;
  return 10;
}

export function usePickerDevice(auto: boolean) {
  const sequence = useRef(0);
  const [position, setPosition] = useState<DevicePosition | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState("");

  const locate = useCallback(() => {
    const id = ++sequence.current;
    const unavailable = () => {
      if (id !== sequence.current) return;
      setStatus("unavailable");
      setMessage("未取得设备位置，可继续搜索地点。");
    };
    if (!window.isSecureContext || !navigator.geolocation) {
      unavailable();
      return;
    }
    setStatus("locating");
    setMessage("正在获取设备位置…");
    try {
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => {
          if (id !== sequence.current) return;
          const { latitude: lat, longitude: lng, accuracy } = coords;
          if (
            ![lat, lng, accuracy].every(Number.isFinite) ||
            Math.abs(lat) > 90 ||
            Math.abs(lng) > 180 ||
            accuracy < 0
          ) {
            unavailable();
            return;
          }
          setPosition({ lat, lng, accuracy });
          setStatus("ready");
          setMessage("定位精度约 " + Math.ceil(accuracy) + " 米");
        },
        unavailable,
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 30000 },
      );
    } catch {
      unavailable();
    }
  }, []);

  useEffect(() => {
    // 让地图外框先打开，取消已关闭弹窗以及开发模式重挂载产生的回调。
    const pending = sequence;
    const timer = auto ? window.setTimeout(locate, 0) : undefined;
    return () => {
      window.clearTimeout(timer);
      pending.current++;
    };
  }, [auto, locate]);

  return { position, status, message, locate };
}
