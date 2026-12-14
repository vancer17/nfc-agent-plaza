// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {createShop, saveShop, withShopDb} from "@/server/shops/store";
import {createThread, releaseThread, type HostThread} from "./host-chat-store";
import {detailsFromNative, getMapLocationContext, mapForThread, mapFromNative, nativeMapResults, openMapAccess, seedMapEvidence, walksFromNative} from "./field-investigation";
import {mapReceipt} from "./map-investigation";
import {place} from "./maps/providers";

const center = {lat:30.1,lng:120.1}, signal = new AbortController().signal;
let temp: string, shop: string, thread: HostThread;
function grant(t = thread, message = "比较甲站、乙站和其他地标") {
  const headers = openMapAccess(t,false,message);
  return JSON.parse(headers["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"] as string;
}
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(),"b1-geotools-"));
  vi.stubEnv("SHOP_DATA_DIR",temp);
  for (const k of ["B1_AMAP_WEB_KEY","AMAP_WEB_SERVICE_KEY","AMAP_MAPS_API_KEY","B1_TENCENT_MAP_KEY","TENCENT_MAP_KEY","B1_OSM_FALLBACK"]) vi.stubEnv(k,"");
  const config = createShop("owner",{name:"示例店",category:"restaurant"});
  config.merchant.address = "示例区某路门面";
  shop = config.merchant.id;
  saveShop("owner",shop,config);
  thread = createThread({owner:"owner",shop,datasource:"qa",period:"week"},"sample");
});
afterEach(() => {vi.unstubAllEnvs();vi.unstubAllGlobals();rmSync(temp,{recursive:true,force:true});});

it("门店文字地址、店名和空地址复用同一定位，其他目的地仍按自己的地址查找",async()=>{
  vi.stubEnv("B1_AMAP_WEB_KEY","fixture");
  const geocode = vi.fn(async()=>Response.json({status:"1",geocodes:[{level:"兴趣点",location:"120.3,30.3"}]}));
  vi.stubGlobal("fetch",geocode);
  openMapAccess(thread,false,"", {label:"测试入口",latitude:30.1,longitude:120.1});
  expect(getMapLocationContext(thread,"owner",shop)).toMatchObject({registeredAddress:"示例区某路门面",source:"session"});
  for(const address of [undefined,"示例区某路门面","示例店","测试入口"]){
    expect((await mapForThread({address},thread,"owner",shop,signal)).center?.name).toBe("测试入口");
  }
  expect(geocode).not.toHaveBeenCalled();
  expect((await mapForThread({address:"其他地标"},thread,"owner",shop,signal)).center?.lng).toBe(120.3);
  expect(geocode).toHaveBeenCalledTimes(1);
});

it("缺乏新定位依据时多个关键词、半径和重试仅触发一次门店地理编码；不同地点可重试",async()=>{
  vi.stubEnv("B1_AMAP_WEB_KEY","fixture");
  const fetcher=vi.fn(async()=>Response.json({status:"1",geocodes:[{level:"道路",location:"120.2,30.2"}]}));
  vi.stubGlobal("fetch",fetcher);
  const token=grant();
  const responses=await Promise.all([mapFromNative(token,{keyword:"餐厅"},signal),mapFromNative(token,{keyword:"公交"},signal)]);
  expect(responses[0]).toContain('"code":"coarse"');
  await mapFromNative(token,{address:"示例区某路门面",radiusMeters:400,origin:"甲站"},signal);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(nativeMapResults(thread,0)).toHaveLength(1);
  await mapFromNative(token,{address:"其他地标"},signal);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("仅可追查授权会话产生的完整来源 ID；历史详情保留来源，路网矩阵按起点到店计算",async()=>{
  vi.stubEnv("B1_TENCENT_MAP_KEY","fixture");
  const urls:URL[]=[];
  vi.stubGlobal("fetch",async(u:URL)=>{
    urls.push(u);
    if(u.pathname.endsWith("/matrix")) return Response.json({status:0,result:{rows:[
      {elements:[{distance:50,duration:61}]},{elements:[{distance:930,duration:730}]}]}});
    if(u.pathname.endsWith("/detail")) return Response.json({status:0,data:[{id:"a",title:"甲站",category:"车站"}]});
    return Response.json({status:0,data:[{id:"wrong",star_level:5,avg_price:999},{id:"a",star_level:4.5,avg_price:30,opening_hours:"8:00-16:00"}]});
  });
  const headers = openMapAccess(thread,false,"步行比较", {label:"测试入口",latitude:30.1,longitude:120.1});
  const token=JSON.parse(headers["X-QwenPaw-Data-Mcp-Headers"]).b1_maps["X-B1-Map-Access"];
  const receipt=mapReceipt("测试周边","车站",800);
  receipt.places=[place("腾讯地图","a","甲站",center,"",center),place("腾讯地图","b","乙站",{lat:30.11,lng:120.11},"",center)];
  seedMapEvidence(thread,receipt);
  const foreign=grant(createThread({owner:"owner",shop,datasource:"qa",period:"week"},"other"));
  const ref={source:"腾讯地图",id:"a"};
  await expect(detailsFromNative(foreign,[ref],signal)).rejects.toMatchObject({status:422});
  await expect(detailsFromNative(token,[{...ref,source:"高德地图"}],signal)).rejects.toMatchObject({status:422});
  expect(urls).toHaveLength(0);
  const detail=await detailsFromNative(token,[ref],signal);
  expect(detail).toContain('"rating":4.5');
  expect(detail).not.toContain("999");
  expect(nativeMapResults(thread,0)[0].details?.[0]).toMatchObject({reference:ref,averagePrice:30});
  expect(withShopDb(db=>String(db.prepare("SELECT results FROM b1_map_access WHERE session=?").get(thread.id)?.results))).not.toContain("averagePrice");
  await walksFromNative(token,{origins:[ref,{source:"腾讯地图",id:"b"}]},signal);
  const matrix=urls.find(u=>u.pathname.endsWith("/matrix"));
  expect(matrix?.searchParams.get("from")).toBe("30.100000,120.100000;30.110000,120.110000");
  expect(matrix?.searchParams.get("to")?.split(";")).toHaveLength(1);
  expect(nativeMapResults(thread,1)[0].walks).toMatchObject([{origin:"甲站",durationSeconds:61},{origin:"乙站",distanceMeters:930}]);
  releaseThread(thread);
  await expect(detailsFromNative(token,[ref],signal)).rejects.toMatchObject({status:403});
});

it("开源标签和未获商业富信息权限均保留实际可读字段，未读取正文或假设评分",async()=>{
  const ref={source:"OpenStreetMap",id:"N12"};
  const receipt=mapReceipt("测试样本");
  receipt.places=[place(ref.source,ref.id,"公园",center,"",center),place("腾讯地图","a","乙店",center,"",center)];
  const token=grant();
  seedMapEvidence(thread,receipt);
  vi.stubGlobal("fetch",async(url:URL)=>url.host==="api.openstreetmap.org"
    ? Response.json({elements:[{type:"node",id:12,tags:{name:"公园",tourism:"attraction",opening_hours:"24/7"}}]})
    : url.pathname.endsWith("/detail") ? Response.json({status:0,data:[{id:"a",title:"乙店"}]}) : Response.json({status:113}));
  expect(await detailsFromNative(token,[ref],signal)).toContain('"openingHours":"24/7"');
  vi.stubEnv("B1_TENCENT_MAP_KEY","fixture");
  const minimal=await detailsFromNative(token,[{source:"腾讯地图",id:"a"}],signal);
  expect(minimal).toContain("当前腾讯 Key 仅返回基础地点详情");
  expect(minimal).not.toContain('"rating"');
});

it("显式表单所得的地址定位在本轮用于不同的周边关键词，中心回执只展示一次",async()=>{
  vi.stubEnv("B1_AMAP_WEB_KEY","fixture");
  let geocodes=0;
  vi.stubGlobal("fetch",async(url:URL)=>{
    if(url.pathname.includes("geocode")){
      geocodes++;
      return Response.json({status:"1",geocodes:[{level:"兴趣点",location:"120.1,30.1",formatted_address:"服务端规范门牌"}]});
    }
    return Response.json({status:"1",pois:[],count:"0"});
  });
  const token=grant();
  seedMapEvidence(thread,await mapForThread({},thread,"owner",shop,signal));
  await mapFromNative(token,{},signal);
  await mapFromNative(token,{keyword:"餐饮"},signal);
  await mapFromNative(token,{keyword:"地铁"},signal);
  expect(geocodes).toBe(1);
  expect(nativeMapResults(thread,0).map(r=>r.keyword)).toEqual(["餐饮","地铁"]);
});
