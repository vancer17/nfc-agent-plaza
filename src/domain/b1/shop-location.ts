/** 地图工具、首轮对话和经营依据共享同一门店位置。仅调用者明确选择的会话位置优先。 */
import type { ShopConfig } from "../shops";
import type { ShopMapPin } from "../shop-map";

interface PrivateLocation {
  label: string;
  latitude?: number | null;
  longitude?: number | null;
}
interface ResolvedShopLocation {
  registeredAddress: string;
  label: string;
  center?: Pick<ShopMapPin, "lat" | "lng" | "crs">;
  source: "session" | "shop" | "private" | "registered" | "missing";
}

/** 旧版私有定位按浏览器 GPS 的 WGS84 解读；其内容只在门店的授权诊断范围内读取。 */
export function resolveShopLocation(
  shop: Pick<ShopConfig, "merchant">,
  sessionLocation?: PrivateLocation | null,
  privateLocation?: PrivateLocation | null,
): ResolvedShopLocation {
  const registeredAddress = shop.merchant.address.trim();
  const fromPrivate = (location: PrivateLocation, source: "session" | "private"): ResolvedShopLocation => ({
    registeredAddress,
    label: location.label.trim() || registeredAddress,
    source,
    ...(location.latitude != null && location.longitude != null
      ? { center: { lat: location.latitude, lng: location.longitude, crs: "wgs84" } }
      : {}),
  });
  if (sessionLocation) return fromPrivate(sessionLocation, "session");
  const pin = shop.merchant.mapPin;
  if (pin)
    return {
      registeredAddress,
      label: pin.label,
      source: "shop",
      center: { lat: pin.lat, lng: pin.lng, crs: pin.crs },
    };
  if (privateLocation) return fromPrivate(privateLocation, "private");
  return {
    registeredAddress,
    label: registeredAddress,
    source: registeredAddress ? "registered" : "missing",
  };
}
