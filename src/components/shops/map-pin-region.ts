export type Position = { lat: number; lng: number };
export type Scope = { city: string; district?: string; province?: string };
export type Region = Scope & { center: Position; bbox?: [number, number, number, number]; zoom: number };
/** 只取地址写明的行政区；上级城市由服务端的区划数据确定。 */
export function readScope(text: string, fromAddress = false): Scope {
  const trimmed = text.trim();
  const province = trimmed.match(
    /^(?:[^省市区县]{2,8}省|内蒙古自治区|广西壮族自治区|宁夏回族自治区|新疆维吾尔自治区|西藏自治区)/u,
  )?.[0];
  const local = trimmed.slice(province?.length || 0).trim();
  const separated = local.split(/[\s·,，/]+/u).filter(Boolean);
  if (!fromAddress && separated.length > 1) {
    return { city: separated[0], district: separated.slice(1).join(""), province };
  }
  const city = local.match(/^([^市区县]{1,14}市)/u)?.[1] ?? "";
  const district = local.slice(city.length).match(/^([^市区县]{1,12}[区县旗])/u)?.[1];
  if (city || (district && !/(小区|社区|景区|校区|厂区)$/u.test(district))) {
    return { city, district, province };
  }
  return { city: fromAddress ? "" : local, province };
}

export function scopeLabel(scope: Scope) {
  return [scope.city, scope.district].filter(Boolean).join(" · ");
}

/** 只有城市简称或单独区县需要先解析所属城市。 */
export function needsAreaLookup(scope: Scope) {
  if (!scope.city && !scope.district) return false;
  const fullCity = /(?:市|自治州|地区|盟|特别行政区)$/u.test(scope.city);
  return !fullCity || Boolean(scope.district && !/[区县旗市]$/u.test(scope.district));
}

export function inside(box: NonNullable<Region["bbox"]>, point: Position) {
  return point.lng >= box[0] && point.lng <= box[2] && point.lat >= box[1] && point.lat <= box[3];
}
