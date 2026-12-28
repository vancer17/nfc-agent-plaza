/** 组装经营诊断会话的工具请求头，单店地图和资料独立授权，地图依据沿用工作台逐轮历史。 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { B1MapRequest, B1MapResult, B1MapPlace, MapReference } from "@/domain/b1/map-investigation";
import type { FieldEvidence } from "@/domain/b1/history";
import type { B1LocationInput } from "@/domain/b1/diagnosis";
import { withShopDb, requireOwnedShop } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { transaction, type HostThread } from "./host-chat-store";
import { openStoreAccess, storeToolHeader, storeToolServer } from "./store-access";
import { mapEvidenceForHistory } from "@/domain/b1/map-investigation";
export { mapEvidenceForHistory } from "@/domain/b1/map-investigation";
import { resolveShopLocation } from "@/domain/b1/shop-location";
import { investigatePlaceDetails, investigateWalks, type ReferencedPlace } from "./maps/follow-up";
import { wgs84ToGcj02 } from "../../../third-party/site-selection/geo";
import { investigateMap, mapReceipt } from "./map-investigation";

type Location = Pick<B1LocationInput, "label" | "latitude" | "longitude">;
export const mapToolServer = "b1_maps";

function schema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_map_access (
    session TEXT PRIMARY KEY REFERENCES b1_host_sessions(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE, lease TEXT NOT NULL, location TEXT, user_text TEXT NOT NULL DEFAULT '',
    seed TEXT, results TEXT NOT NULL DEFAULT '[]', workspace_allowlist TEXT)`);
  const columns=db.prepare("PRAGMA table_info(b1_map_access)").all();
  if (!columns.some(row=>row.name==="workspace_allowlist"))
    db.exec("ALTER TABLE b1_map_access ADD COLUMN workspace_allowlist TEXT");
  if (!columns.some(row=>row.name==="seed"))
    db.exec("ALTER TABLE b1_map_access ADD COLUMN seed TEXT");
  if (!columns.some(row=>row.name==="user_text"))
    db.exec("ALTER TABLE b1_map_access ADD COLUMN user_text TEXT NOT NULL DEFAULT ''");
}
const hash = (value:string) => createHash("sha256").update(value).digest("hex");

/** 按会话租约组装 Host 工具头。跨店仅签发只读经营凭证，单店另用用户原话、位置和资料清单限定地图服务。 */
export function openMapAccess(
  thread: HostThread, resume: boolean, message: string, location?: Location, allowedFileIds?: readonly string[],
): Record<string, string> {
  const servers: Record<string, Record<string, string>> = {};
  withShopDb(
    /** 在同一业务库连接内更新本轮授权，避免两类工具看到不同的资料限制。 */
    (db: DatabaseSync): void => transaction(db,
      /** 先查会话所属范围，再为可用服务分别签发凭证，追问沿用上游已保存的凭证。 */
      (): void => {
        const store = openStoreAccess(db, thread, resume, allowedFileIds !== undefined);
        if (store.token) servers[storeToolServer] = { [storeToolHeader]: store.token };
        if (store.group) return;
        schema(db);
        const token = randomBytes(32).toString("hex");
        db.prepare(`INSERT INTO b1_map_access(session,token_hash,lease,location,user_text,workspace_allowlist) VALUES(?,?,?,?,?,?)
          ON CONFLICT(session) DO UPDATE SET token_hash=CASE WHEN ? THEN token_hash ELSE excluded.token_hash END,
          lease=excluded.lease,location=COALESCE(excluded.location,location),user_text=excluded.user_text,seed=NULL,results='[]',
          workspace_allowlist=CASE WHEN ? THEN COALESCE(excluded.workspace_allowlist,workspace_allowlist) ELSE excluded.workspace_allowlist END`)
          .run(thread.id, hash(token), thread.lease, location ? JSON.stringify(location) : null, message,
            allowedFileIds === undefined ? null : JSON.stringify([...new Set(allowedFileIds)]), Number(resume), Number(resume));
        servers[mapToolServer] = { "X-B1-Map-Access": token };
      },
    ),
  );
  return {"X-QwenPaw-Data-Mcp-Headers": JSON.stringify(servers)};
}

/** 追问仍属原运行。使用当前工作台租约核对归属后，读取它在上一段执行时承诺的资料范围。 */
export function resumedWorkspaceRestriction(thread:HostThread,owner:string,shop:string):string[]|undefined {
  return withShopDb(db=>{
    schema(db);
    const row=db.prepare(`SELECT g.workspace_allowlist FROM b1_map_access g JOIN b1_host_sessions s ON s.id=g.session
      WHERE s.id=? AND s.owner=? AND s.shop=? AND s.lease=? AND s.until_ms>?`)
      .get(thread.id,owner,shop,thread.lease,Date.now());
    return row?.workspace_allowlist==null?undefined:JSON.parse(String(row.workspace_allowlist)) as string[];
  });
}

function privateLocation(shopId: string): Location | null {
  return withShopDb(db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_inputs'").get()) return null;
    const row = db.prepare("SELECT payload FROM b1_inputs WHERE shop=? AND kind='location' AND window='profile'").get(shopId);
    return row ? JSON.parse(String(row.payload)) as Location | null : null;
  });
}

const normalize = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");

function shopRequest(input: B1MapRequest, owner: string, shopId: string, location?: Location|null) {
  const shop = requireOwnedShop(owner, shopId);
  const selected = resolveShopLocation(shop, location, privateLocation(shopId));
  const aliases = [shop.merchant.name, selected.registeredAddress, selected.label, shop.merchant.mapPin?.label || ""];
  if (input.address?.trim() && !aliases.some(label => label && normalize(input.address!) === normalize(label))) return input;
  return {...input, address: selected.label || selected.registeredAddress || input.address,
    center: input.center ?? selected.center, shopName: shop.merchant.name};
}

export function mapForShop(input:B1MapRequest, owner:string, shopId:string, location?:Location|null, signal?:AbortSignal) {
  return investigateMap(shopRequest(input,owner,shopId,location),signal);
}

function sessionLocation(thread: HostThread, owner: string, shopId: string) {
  return withShopDb(db => {
    schema(db);
    const row = db.prepare(`SELECT g.location FROM b1_map_access g JOIN b1_host_sessions s ON s.id=g.session
      WHERE s.id=? AND s.owner=? AND s.shop=? AND s.lease=?`)
      .get(thread.id, owner, shopId, thread.lease);
    return row?.location ? JSON.parse(String(row.location)) as Location : null;
  });
}

export function getMapLocationContext(thread: HostThread, owner: string, shopId: string) {
  return resolveShopLocation(requireOwnedShop(owner,shopId),sessionLocation(thread,owner,shopId),privateLocation(shopId));
}

export function mapForThread(input:B1MapRequest,thread:HostThread,owner:string,shopId:string,signal?:AbortSignal) {
  return mapForShop(input,owner,shopId,sessionLocation(thread,owner,shopId),signal);
}


// SQLite 仅写入适于历史留存的字段；短时即时回执在进程重启后自然回退到可重查的来源引用。
type LiveDetails = Map<string, {expires:number; result:B1MapResult}>;
const processCache = globalThis as typeof globalThis & {b1LiveMapDetails?:LiveDetails};
const liveDetails = processCache.b1LiveMapDetails ??= new Map();
function liveKey(session: string, lease: string, index: number) {return JSON.stringify([session,lease,index]);}

/** 初始表单与后续原生工具共享同一批来源引用。表单回执单独计数。 */
export function seedMapEvidence(thread: HostThread, result: B1MapResult) {
  withShopDb(db => {
    schema(db);
    db.prepare("UPDATE b1_map_access SET seed=? WHERE session=? AND lease=?")
      .run(JSON.stringify(mapEvidenceForHistory(result)), thread.id, thread.lease);
  });
}

/** 旧地图入口仅回传本次可见的地点与路线，原生会话退出后随该入口删除。 */
function fieldNote(evidence: B1MapResult): string {
  const {route,places,...rest}=evidence;
  return "地图查询回执（只代表查询时点和范围内的数据；点位记录不可换算为客流量）。"+
    JSON.stringify({...rest,places:places.slice(0,40).map(
      /** 旧工具回执只包含核对地点所需的来源与距离。 */
      ({ name, distanceMeters, floor, address, needsReview, source, references }: B1MapPlace): Omit<B1MapPlace, "lat" | "lng" | "id"> =>
        ({ name, distanceMeters, floor, address, needsReview, source, references }),
    ),route:route && {
      origin:route.origin,destination:route.destination,source:route.source,distanceMeters:route.distanceMeters,durationSeconds:route.durationSeconds}});
}

/** 鉴权后才读取用户原话、当前轮记录和本会话历史；校验的次序也适用于详情工具。 */
function authorizedNativeRow(token: string|null) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new ShopError(403,"此工具需要当前经营会话授权。");
  const tokenHash = hash(token);
  const row = withShopDb(db => {
    schema(db);
    return db.prepare(`SELECT s.owner,s.shop,s.upstream,g.lease,g.location,g.session,g.user_text,g.results,g.seed,g.workspace_allowlist FROM b1_map_access g
      JOIN b1_host_sessions s ON s.id=g.session WHERE token_hash=? AND s.lease=g.lease AND s.until_ms>?`).get(tokenHash,Date.now());
  });
  if (!row) throw new ShopError(403,"本轮工具授权已结束。");
  return {row,tokenHash};
}
/** 同一原生租约的文件工具仅需归属信息，不读取经营者的地理或历史资料。 */
export function nativeWorkspaceContext(token:string|null) {
  const {row}=authorizedNativeRow(token);
  return {owner:String(row.owner),shopId:String(row.shop),session:String(row.session),upstream:String(row.upstream),lease:String(row.lease),
    allowedFileIds:row.workspace_allowlist==null?undefined:JSON.parse(String(row.workspace_allowlist)) as string[]};
}
/** 将实际返回的地点与原始来源绑定，地点查询只能使用授权原话或有据可查的地图结果。 */
export function mapProvenance(
  owner: string, shopId: string, location: Location | null, messages: string[], evidence: FieldEvidence[],
): {
  history: B1MapResult[];
  validateNames: (texts: (string | undefined)[]) => void;
  findPlace: (reference: MapReference) => ReferencedPlace;
} {
  const shop = requireOwnedShop(owner, shopId);
  const selected = resolveShopLocation(shop, location, privateLocation(shopId));
  const names = [shop.merchant.name, selected.registeredAddress, selected.label, ...messages];
  const places = new Map<string, B1MapPlace>();
  const history: B1MapResult[] = [];
  for (const item of evidence) {
    if (item.kind === "photo") names.push(...item.visibleText);
    if (item.kind !== "map") continue;
    history.push(item);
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
  return { history, validateNames, findPlace };
}

type NativeContext = ReturnType<typeof mapProvenance> & {
  owner: string; shopId: string; session: string; lease: string; tokenHash: string;
  location: Location | null; current: B1MapResult[];
};

/** 旧授权只在原生会话内部使用，业务轮次的地图工具不访问此处历史。 */
function nativeContext(token: string | null): NativeContext {
  const { row, tokenHash } = authorizedNativeRow(token);
  if (row.workspace_allowlist != null) throw new ShopError(403, "经营者指定本轮只使用所选资料。");
  const owner = String(row.owner), shopId = String(row.shop), session = String(row.session), lease = String(row.lease);
  const location: Location | null = row.location ? JSON.parse(String(row.location)) : null;
  const messages = [String(row.user_text)];
  const evidence: FieldEvidence[] = [];
  withShopDb(
    /** 只收集旧会话内有限轮次的来源，不能使用其他会话的地点。 */
    (db: DatabaseSync): void => {
      const turns = db.prepare("SELECT visible FROM b1_history_turns WHERE session=? ORDER BY seq DESC LIMIT 20").all(session);
      for (const stored of turns.reverse()) {
        const turn: {question: string; fieldEvidence?: FieldEvidence[]} = JSON.parse(String(stored.visible));
        messages.push(turn.question);
        evidence.push(...(turn.fieldEvidence ?? []));
      }
    },
  );
  const current: B1MapResult[] = JSON.parse(String(row.results));
  if (row.seed) current.unshift(JSON.parse(String(row.seed)));
  return { owner, shopId, session, lease, tokenHash, location, current,
    ...mapProvenance(owner, shopId, location, messages, [...evidence, ...current]) };
}

function sameFailure(a: B1MapResult, b: B1MapResult) {
  const x = a.locationIssue, y = b.locationIssue;
  return !!x && !!y && x.code === y.code && normalize(x.address) === normalize(y.address) && normalize(x.scope) === normalize(y.scope);
}

function sameCenter(a: B1MapResult["center"], b: B1MapRequest["center"] | B1MapResult["center"]) {
  if (!a || !b) return false;
  const target = "crs" in b && b.crs === "wgs84" ? wgs84ToGcj02(b.lat,b.lng) : b;
  return Math.abs(a.lat-target.lat)<1e-7 && Math.abs(a.lng-target.lng)<1e-7;
}

function centerOnly(result: B1MapResult) {
  return !!result.center && !result.keyword && !result.route && !result.details && !result.walks && !result.places.length;
}

function record(context: NativeContext, result: B1MapResult) {
  withShopDb(db => {
    const predicate = `token_hash=? AND lease=? AND EXISTS (SELECT 1 FROM b1_host_sessions s
      WHERE s.id=b1_map_access.session AND s.lease=b1_map_access.lease AND s.until_ms>?)`;
    const args = [context.tokenHash,context.lease,Date.now()];
    const row = db.prepare("SELECT results,seed FROM b1_map_access WHERE " + predicate).get(...args);
    if (!row) throw new ShopError(409,"本轮经营诊断已结束。");
    const existing = JSON.parse(String(row.results)) as B1MapResult[];
    const index = existing.length;
    if (row.seed) existing.push(JSON.parse(String(row.seed)));
    if (existing.some(item => sameFailure(item, result) ||
      centerOnly(result) && sameCenter(item.center,result.center) &&
      item.locationQuery?.address===result.locationQuery?.address && item.locationQuery?.scope===result.locationQuery?.scope)) return;
    const saved = db.prepare("UPDATE b1_map_access SET results=json_insert(results,'$[#]',json(?)) WHERE " + predicate)
      .run(JSON.stringify(mapEvidenceForHistory(result)),...args).changes;
    if (!saved) throw new ShopError(409,"本轮经营诊断已结束。");
    if (result.details) {
      for (const [key, item] of liveDetails) if (item.expires <= Date.now()) liveDetails.delete(key);
      if (liveDetails.size >= 128) liveDetails.delete(liveDetails.keys().next().value!);
      const key = liveKey(context.session,context.lease,index);
      liveDetails.set(key,{expires:Date.now()+300000,result});
      setTimeout(() => liveDetails.delete(key),300000).unref();
    }
  });
  return fieldNote(result);
}

const pendingCenters = new Map<string, Promise<B1MapResult>>();

async function destination(context: NativeContext, input: B1MapRequest, signal: AbortSignal) {
  const {address, city, center} = shopRequest(input,context.owner,context.shopId,context.location);
  const resolved = context.current.findLast(item => item.center && item.locationQuery &&
    normalize(item.locationQuery.address)===normalize(address || "") &&
    normalize(item.locationQuery.scope)===normalize(city || "") && (!center || sameCenter(item.center,center)));
  if (resolved) return {...mapReceipt("门店位置核实"), center:resolved.center,source:resolved.source,
    observedAt:resolved.observedAt,locationQuery:resolved.locationQuery};
  if (!center) {
    const prior = context.history.findLast(item => {
      const issue = item.locationIssue;
      return issue && (issue.code !== "service_unavailable" || context.current.includes(item)) &&
        normalize(issue.address) === normalize(address || "") && normalize(issue.scope) === normalize(city || "");
    });
    if (prior) return {...prior, notes: [...prior.notes.filter(n => !n.startsWith("沿用此前")), "沿用此前对同一地址的定位回执，请选点或补充新的定位信息。"]};
  }
  const key = JSON.stringify([context.session,context.lease,normalize(address || ""),normalize(city || ""),center]);
  let pending = pendingCenters.get(key);
  if (!pending) {
    pending = investigateMap({address, city, center},signal).finally(() => pendingCenters.delete(key));
    pendingCenters.set(key,pending);
  }
  return pending;
}

export async function mapFromNative(token:string|null,input:B1MapRequest,signal:AbortSignal) {
  const context = nativeContext(token);
  context.validateNames([input.address,input.origin,input.city]);
  const resolved = shopRequest(input,context.owner,context.shopId,context.location);
  const base = await destination(context,input,signal);
  if (!base.center || (!input.keyword && !input.origin)) return record(context,base);
  const result = await investigateMap({...resolved, address:base.center.name, center:{lat:base.center.lat,lng:base.center.lng,crs:"gcj02"}},signal);
  result.locationQuery = base.locationQuery;
  return record(context,result);
}

export async function detailsFromNative(token: string|null, refs: MapReference[], signal: AbortSignal) {
  const context = nativeContext(token);
  const items = refs.map(context.findPlace);
  return record(context,await investigatePlaceDetails(items,signal));
}

export async function walksFromNative(token: string|null, input: {
  origins: ({name:string}|MapReference)[]; address?:string; city?:string
}, signal: AbortSignal) {
  const context = nativeContext(token);
  context.validateNames([input.address,input.city,...input.origins.map(o => "name" in o ? o.name : undefined)]);
  const origins = input.origins.map(o => "name" in o ? o : context.findPlace(o));
  const base = await destination(context,{address:input.address,city:input.city},signal);
  return record(context,await investigateWalks(base,origins,input.city || "",signal));
}

export function nativeMapResults(thread:HostThread,after:number):B1MapResult[] {
  return withShopDb(db=>{
    const row=db.prepare("SELECT results FROM b1_map_access WHERE session=? AND lease=?").get(thread.id,thread.lease);
    if (!row) return [];
    return (JSON.parse(String(row.results)) as B1MapResult[]).slice(after).map((result,index) => {
      const live = liveDetails.get(liveKey(thread.id,thread.lease,after+index));
      return live && live.expires > Date.now() ? live.result : result;
    });
  });
}
