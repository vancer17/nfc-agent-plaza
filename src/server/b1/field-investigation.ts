/** B1 地图取证所用的门店定位和地点来源核验。只接受当前业务轮次收集的经营者原话及地图记录。 */
import type { DatabaseSync } from "node:sqlite";
import type { B1MapRequest, B1MapResult, B1MapPlace, MapReference } from "@/domain/b1/map-investigation";
import type { B1LocationInput } from "@/domain/b1/diagnosis";
import { resolveShopLocation } from "@/domain/b1/shop-location";
import { shopConfigSchema } from "@/domain/shops";
import { ShopError } from "@/server/shops/http";
import type { ReferencedPlace } from "./maps/follow-up";
import { contextSchema } from "./chat-input";
import { digest, type Run } from "./chat-store";

/** 仅取定位所需的名称和坐标，不传入保存策略及修订号。 */
type Location = Pick<B1LocationInput, "label" | "latitude" | "longitude">;

/** 名称核验和实际查询使用同一次读取，避免两次查询间切换到已撤销或不同的定位来源。 */
interface MapLocation {
  name: string;
  pinLabel?: string;
  baiduPoiId?: string;
  selected: ReturnType<typeof resolveShopLocation>;
  version: string;
}

/** 同一业务连接解析本问标注、正式入口、旧版私有位置和登记地址，只为实际来源计算版本摘要。 */
export function mapLocation(db: DatabaseSync, owner: string, shopId: string, location?: Location): MapLocation {
  const row = db.prepare(`SELECT json_extract(config,'$.merchant') merchant, json_extract(config,'$.version') version
    FROM shops WHERE id=? AND owner=?`).get(shopId, owner);
  if (!row) throw new ShopError(403, "无法核对当前门店位置。");
  const merchant = shopConfigSchema.shape.merchant.parse(JSON.parse(String(row.merchant)));
  const saved = !location && !merchant.mapPin &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='b1_inputs'").get()
    ? db.prepare("SELECT payload,revision FROM b1_inputs WHERE shop=? AND kind='location' AND window='profile'").get(shopId)
    : undefined;
  const selected = resolveShopLocation({ merchant }, location, saved && JSON.parse(String(saved.payload)));
  const revision = selected.source === "private" ? saved?.revision : selected.source === "session" ? undefined : row.version;
  const version = digest(JSON.stringify([selected, revision, merchant.name]));
  const pin = merchant.mapPin;
  const baiduPoiId = selected.source === "shop" && pin?.source === "baidu" ? pin.providerPoiId : undefined;
  return { name: merchant.name, pinLabel: pin?.label, baiduPoiId, selected, version };
}

/** 已发给地图或模型的位置不可更换来源。未使用位置的运行不读取门店定位。 */
export function currentMapLocation(db: DatabaseSync, run: Run): boolean {
  const ref = db.prepare("SELECT version FROM b1_run_locations WHERE run=?").get(run.id);
  if (!ref) return true;
  const { location } = contextSchema.parse(JSON.parse(run.input));
  return ref.version === mapLocation(db, run.owner, run.scope, location).version;
}

/** 原文比对只忽略字符宽度、大小写、标点和空格。 */
function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
}

/** 门店名称和正式地址复用经营者指定的位置，其余明确地点仍按原文查询。 */
export function mapForShop(input: B1MapRequest, location: MapLocation): B1MapRequest {
  const { name, selected, pinLabel } = location;
  const aliases = [name, selected.registeredAddress, selected.label, pinLabel ?? ""];
  if (input.address?.trim() && !aliases.map(normalize).includes(normalize(input.address))) return input;
  return { ...input, address: selected.label || selected.registeredAddress || input.address,
    center: input.center ?? selected.center, shopName: name, baiduPoiId: location.baiduPoiId };
}

/** 从本轮真实来源建立名称依据和供应商地点索引，供地图检索、详情与路线复查共用。 */
export function mapProvenance(
  location: MapLocation, messages: string[], evidence: B1MapResult[],
): {
  validateNames: (texts: (string | undefined)[]) => boolean;
  findPlace: (reference: MapReference) => ReferencedPlace;
} {
  const stored = [location.name, location.selected.registeredAddress, location.selected.label].map(normalize);
  const names = [...messages];
  const places = new Map<string, B1MapPlace>();
  for (const item of evidence) {
    if (item.center) names.push(item.center.name);
    if (item.route) names.push(item.route.origin.name, item.route.destination.name);
    for (const place of item.matchedStore ? [item.matchedStore, ...item.places] : item.places) {
      names.push(place.name, place.address);
      for (const ref of place.references ?? []) places.set(JSON.stringify([ref.source, ref.id]), place);
    }
  }
  const allowed = names.filter(Boolean).map(normalize);
  /** 拒绝模型自行补写的地点。只有实际依赖门店资料的名称才需要绑定门店位置。 */
  function validateNames(texts: (string | undefined)[]): boolean {
    let usesShop = false;
    for (const text of texts) {
      if (!text?.trim()) continue;
      const key = normalize(text);
      /** 只在来源文本中查找原文，允许标点和空格差异。 */
      const matches = (source: string): boolean => Boolean(key) && source.includes(key);
      if (allowed.some(matches)) continue;
      if (!stored.some(matches)) throw new ShopError(422, "请使用店主原话、门店资料或本次回执中的地点名称。当前门店可留空。");
      usesShop = true;
    }
    return usesShop;
  }
  /** 必须同时匹配供应商与其原始地点编号，不能凭编号跨来源读取。 */
  function findPlace(reference: MapReference): ReferencedPlace {
    const place = places.get(JSON.stringify([reference.source, reference.id]));
    if (!place) throw new ShopError(422, "该来源和地点 ID 未出现在已核实的地图回执中。请先检索地点。");
    return { reference, place };
  }
  return { validateNames, findPlace };
}
