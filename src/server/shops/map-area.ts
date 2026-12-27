/** 搜索的省市区名称来自随版本发布的 Vant 区划数据。仅确定归属，不产生门店坐标。 */
import "server-only";
import { areaList } from "@vant/area-data";
import { z } from "zod";

export const mapAreaSchema = z
  .object({
    mode: z.literal("area"),
    city: z.string().trim().max(60).default(""),
    district: z.string().trim().max(60).default(""),
    province: z.string().trim().max(60).default(""),
  })
  .strict();

/** 设备坐标反查行政区的请求；坐标由浏览器以 WGS84 传入。 */
export const mapReverseSchema = z
  .object({
    mode: z.literal("reverse"),
    point: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .strict(),
  })
  .strict();

type Area = { province: string; city: string; district: string };
type Input = Pick<z.infer<typeof mapAreaSchema>, "city" | "district" | "province">;

const rows: Area[] = Object.entries(areaList.county_list).map(([code, district]) => {
  const province = areaList.province_list[code.slice(0, 2) + "0000"];
  const prefecture = areaList.city_list[code.slice(0, 4) + "00"];
  // 直辖市下的“县”、省直辖县级行政区划是列表分组，不能作为城市名发给地图 SDK。
  const city = /市$|特别行政区$/.test(province) ? province : /直辖/.test(prefecture) ? district : prefecture;
  return { province, city, district };
});

function shortName(name: string) {
  return name.replace(
    /(?:壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|自治州|地区|[省市区县旗盟])$/u,
    "",
  );
}

function matches(input: string, official: string) {
  return input === official || (input.length >= 2 && input === shortName(official));
}

export function resolveMapArea({ province, city, district }: Input) {
  if (!city && !district) return { city: "", district: "" };
  const scoped = province ? rows.filter((r) => matches(province, r.province)) : rows;
  const cities = city ? scoped.filter((r) => matches(city, r.city)) : scoped;
  // 单个“萧山”通常由区域输入框放入 city 字段；只有匹配不到城市才将其作为区县检索。
  const districtOnly = Boolean(city && !district && !cities.length);
  const requested = districtOnly ? city : district;
  const pool = districtOnly ? scoped : cities;
  const hits = requested ? pool.filter((r) => matches(requested, r.district)) : pool;
  // 精确全称优于去后缀的别称，重名行政区保持待确认。
  const exact = hits.filter((r) => (requested ? r.district === requested : r.city === city));
  const names = new Map<string, Area>();
  for (const row of exact.length ? exact : hits) {
    names.set([row.province, row.city, requested ? row.district : ""].join("/"), row);
  }
  if (names.size !== 1) return { city: "", district: requested, needsCity: true };
  const found = names.values().next().value!;
  return { city: found.city, district: requested ? found.district : "" };
}
