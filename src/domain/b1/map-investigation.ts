/** 门店周边调查的输入、地图要素和来源。返回要素统一为 GCJ-02 坐标。 */

/** 百度地点引用、步行路线和商户地图链接共用的来源标识。 */
export const baiduMapSource = "百度地图";

/** 单次定位、概览或定向检索使用的地点条件。 */
export interface B1MapRequest {
  address?: string;
  shopName?: string;
  /** 正式门店入口的百度地点编号，只供服务端核对本店。 */
  baiduPoiId?: string;
  city?: string;
  /** 仅周边概览工具设置，未指定类别时也实际查询地图。 */
  discover?: true;
  keyword?: string;
  /** 备用地图的原生分类。检索具体名称时不指定。 */
  osmTags?: string[];
  radiusMeters?: number;
  origin?: string;
  center?: { lat: number; lng: number; crs: "gcj02" | "wgs84" };
}

export interface B1MapPoint {
  lng: number;
  lat: number;
  name: string;
}
export interface B1MapPlace extends B1MapPoint {
  id: string;
  source: string;
  address: string;
  /** 地图记录本身的类别，不能从用户的搜索词推断。 */
  category?: string;
  distanceMeters?: number;
  floor?: string;
  needsReview?: boolean;
  /** 跨源合并后仍保留数据供应方与原始 ID。 */
  references: { source: string; id: string }[];
}

export interface MapReference { source: string; id: string }

export interface B1PlaceDetail {
  reference: MapReference;
  name: string;
  address?: string;
  category?: string;
  rating?: number;
  averagePrice?: number;
  openingHours?: string;
  limitations: string[];
}

export interface B1WalkComparison {
  origin: string;
  source?: string;
  distanceMeters?: number;
  durationSeconds?: number;
  note?: string;
}

export interface B1MapRoute {
  origin: B1MapPoint;
  destination: B1MapPoint;
  source: string;
  distanceMeters: number;
  durationSeconds: number;
  /** 供应商返回的路线，坐标顺序 [经度, 纬度]。 */
  path: [number, number][];
}

export interface B1MapResult {
  kind: "map";
  status: "ready" | "partial" | "needs_input" | "unavailable";
  label: string;
  source: string;
  observedAt: string;
  crs: "gcj02";
  center?: B1MapPoint;
  places: B1MapPlace[];
  /** 单独标识本店精确名称和坐标匹配，仍可按来源 ID 继续核查。 */
  matchedStore?: B1MapPlace;
  route?: B1MapRoute;
  details?: B1PlaceDetail[];
  walks?: B1WalkComparison[];
  locationQuery?: {address:string;scope:string};
  locationIssue?: {
    code: "missing_address" | "no_match" | "ambiguous" | "coarse" | "service_unavailable";
    address: string;
    scope: string;
    source: string;
  };
  radiusMeters: number;
  keyword: string;
  notes: string[];
  /** raw 为实际取得行数；unique 为保留下来供核对的点位数，含 ambiguous。 */
  counts?: { raw: number; unique: number; ambiguous: number; removed: number; merged: number };
}

/** 商业扩展字段只用于当轮展示；本机记录和服务端历史共用相同投影。 */
export function mapEvidenceForHistory(result: B1MapResult): B1MapResult {
  if (!result.details) return result;
  return {...result,details:result.details.map(detail => {
    if (detail.reference.source === "OpenStreetMap") return detail;
    return {reference:detail.reference,name:detail.name,
      limitations: [...new Set([...detail.limitations,"商业地点详细字段仅供本轮查看，可按原始 ID 再次查询。"])]};
  })};
}
