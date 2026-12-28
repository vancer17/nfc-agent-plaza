/** B1 地图取证所用的门店定位和地点来源核验。只接受当前业务轮次收集的经营者原话及地图记录。 */
import type { DatabaseSync } from "node:sqlite";
import type { B1MapRequest, B1MapResult, B1MapPlace, MapReference } from "@/domain/b1/map-investigation";
import type { B1LocationInput } from "@/domain/b1/diagnosis";
import { resolveShopLocation } from "@/domain/b1/shop-location";
import { withShopDb, requireOwnedShop } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import type { ReferencedPlace } from "./maps/follow-up";
import { investigateMap } from "./map-investigation";

/** 仅取定位所需的名称和坐标，不传入保存策略及修订号。 */
type Location = Pick<B1LocationInput, "label" | "latitude" | "longitude">;

/** 从已核实归属的门店取得工作台保存的位置，未填报或已撤回时返回空值。 */
function privateLocation(shopId: string): Location | null {
  return withShopDb(
    /** 只读档案位置，不能把经营指标作为地点。 */
    (db: DatabaseSync): Location | null => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='b1_inputs'").get()) return null;
      const row = db.prepare("SELECT payload FROM b1_inputs WHERE shop=? AND kind='location' AND window='profile'").get(shopId);
      return row ? JSON.parse(String(row.payload)) : null;
    },
  );
}

/** 原文比对只忽略字符宽度、大小写、标点和空格。 */
function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
}

/** 门店名称和正式地址复用经营者指定的位置，其余明确地点仍按原文查询。 */
export function mapForShop(
  input: B1MapRequest, owner: string, shopId: string, location?: Location | null, signal?: AbortSignal,
): Promise<B1MapResult> {
  const shop = requireOwnedShop(owner, shopId);
  const selected = resolveShopLocation(shop, location, privateLocation(shopId));
  const aliases = [shop.merchant.name, selected.registeredAddress, selected.label, shop.merchant.mapPin?.label ?? ""];
  if (input.address?.trim() && !aliases.map(normalize).includes(normalize(input.address))) return investigateMap(input, signal);
  return investigateMap({ ...input, address: selected.label || selected.registeredAddress || input.address,
    center: input.center ?? selected.center, shopName: shop.merchant.name }, signal);
}

/** 从本轮真实来源建立名称依据和供应商地点索引，供地图检索、详情与路线复查共用。 */
export function mapProvenance(
  owner: string, shopId: string, location: Location | null, messages: string[], evidence: B1MapResult[],
): {
  validateNames: (texts: (string | undefined)[]) => void;
  findPlace: (reference: MapReference) => ReferencedPlace;
} {
  const shop = requireOwnedShop(owner, shopId);
  const selected = resolveShopLocation(shop, location, privateLocation(shopId));
  const names = [shop.merchant.name, selected.registeredAddress, selected.label, ...messages];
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
  /** 拒绝模型自行补写的门牌、起点和城市。 */
  function validateNames(texts: (string | undefined)[]): void {
    for (const text of texts) {
      if (!text?.trim()) continue;
      const key = normalize(text);
      if (!key || !allowed.some(
        /** 只在来源文本中查找原文，允许标点和空格差异。 */
        (source: string): boolean => source.includes(key),
      )) throw new ShopError(422, "请使用店主原话、门店资料或本次回执中的地点名称。当前门店可留空。");
    }
  }
  /** 必须同时匹配供应商与其原始地点编号，不能凭编号跨来源读取。 */
  function findPlace(reference: MapReference): ReferencedPlace {
    const place = places.get(JSON.stringify([reference.source, reference.id]));
    if (!place) throw new ShopError(422, "该来源和地点 ID 未出现在已核实的地图回执中。请先检索地点。");
    return { reference, place };
  }
  return { validateNames, findPlace };
}
