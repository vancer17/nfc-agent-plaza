import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { createShop, saveShop } from "@/server/shops/store";
import { GET,POST } from "@/app/api/a2/cutout/route";
import { identity } from "./http";
import { insertAsset } from "./library";

let temp: string, cardId: string;
const url = "http://localhost/api/a2/cutout";
let cookie = "";
const video = {id:"usr_video",name:"个人片段",kind:"video" as const,frames:90,width:320,height:180,bytes:8};
const image = {...video,id:"usr_background",kind:"image" as const,frames:null};

beforeEach(() => {
  temp=mkdtempSync(join(tmpdir(),"cutout-test-"));
  vi.stubEnv("A2_DATA_DIR",join(temp,"library"));
  vi.stubEnv("SHOP_DATA_DIR",join(temp,"shops"));
  vi.stubEnv("A2_CUTOUT_RUNTIME",join(temp,"uninstalled"));
  const draft = createShop("manager",{name:"验收小馆",category:"restaurant"});
  cardId = saveShop("manager",draft.merchant.id,{...draft,status:"active",enabledApps:["a2"]}).cards[0].cardId;
  const session = identity(new Request(url), true);
  const {owner} = session;
  cookie = session.cookie!.split(";")[0];
  insertAsset(owner,video);
  insertAsset("another-owner",image);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(temp,{force:true,recursive:true}); });

function submit(changes:object={},headers:Record<string,string>={cookie}) {
  return POST(new Request(url,{method:"POST",headers,body:JSON.stringify({cardId,sourceAssetId:video.id,
    subject:"people",startFrame:0,durationFrames:90,background:{kind:"color",value:"#778899"},...changes})}));
}

it("拒绝越界时段、其他设备的图片、非授权门店图片和跨站请求",async () => {
  expect((await submit({startFrame:1})).status).toBe(422);
  expect((await submit({background:{kind:"asset",value:image.id}})).status).toBe(404);
  expect((await submit({background:{kind:"merchant",value:"photo_998b62a3-cf45-4442-8c62-a1757492fc79"}})).status).toBe(404);
  expect((await submit({background:{kind:"color",value:"/tmp/image.jpg"}})).status).toBe(422);
  expect((await submit({},{cookie,origin:"https://elsewhere.test"})).status).toBe(403);
  expect((await submit({},{})).status).toBe(401);
});

it("本机缺少模型时返回可展示的错误，未授权设备无法读取私有作业",async () => {
  expect((await submit()).status).toBe(503);
  expect((await GET(new Request(url+"?id=unavailable",{headers:{cookie}}))).status).toBe(404);
});
