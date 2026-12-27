// @vitest-environment node
/** 用临时门店和合成图检验照片的会话归属、媒体校验及可选的真实模型路径。 */
import {execFileSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {GET} from "@/app/api/merchant/shops/[id]/diagnosis/chat/photo/route";
import {createShop, withShopDb} from "@/server/shops/store";
import {createThread} from "./host-chat-store";
import type {HistoryExchange} from "@/domain/b1/history";
import {saveWorkspaceUpload,getWorkspaceAttachments} from "./workspace-store";
import {prepareWorkspaceInput} from "./chat-workspace-inputs";
import {inspectFieldPhoto, removeFieldPhoto} from "./field-photo";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const token = "4".repeat(64);
const owner = createHash("sha256").update(token).digest("hex");
let dir: string, shop: string;
const live = process.env.B1_PHOTO_LIVE_TEST === "1";

beforeEach(() => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  dir = mkdtempSync(join(tmpdir(),"b1-test-patrol-"));
  vi.stubEnv("SHOP_DATA_DIR",dir);
  shop = createShop(owner,{name:"照片测试",category:"restaurant"}).merchant.id;
  vi.stubEnv("B1_HOST_SHOP_ID",shop);
  vi.stubEnv("B1_HOST_DATASOURCE_ID","photo-test");
  if (!live) {
    vi.stubEnv("B1_VISION_API_KEY","");
    vi.stubEnv("ALIBABA_API_KEY","");
  }
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir,{recursive:true,force:true}); });

function thread() {
  const sessionId = createThread({owner,shop,datasource:"photo-test",period:"week"},"isolated").id;
  return {owner,shop,sessionId};
}
function photo() {
  const data = execFileSync("ffmpeg",["-loglevel","error","-f","lavfi","-i","color=c=white:s=480x240",
    "-vf","drawtext=text='LUNCH 59':fontsize=48:fontcolor=black:x=55:y=85","-frames:v","1","-threads","1","-f","image2pipe","-c:v","png","pipe:1"]);
  return new File([new Uint8Array(data)],"午市.png",{type:"image/png"});
}
function get(url:string, credential=token) {
  return GET(new Request(new URL(url,"https://store.test"),{headers:{Cookie:"shop_manager="+credential}}),{params:Promise.resolve({id:shop})});
}

it("Demo 跨设备可读取原会话 WebP，错误会话仍拒绝，删除后同步清除图片",async()=>{
  const scope=thread(), other=thread();
  const result=await inspectFieldPhoto(scope,photo(),"核对午餐价格",new AbortController().signal);
  if (!live) expect(result).toMatchObject({status:"unavailable",visibleText:[],observations:[]});
  const own=await get(result.url);
  expect(own.status).toBe(200);
  expect(own.headers.get("Content-Type")).toBe("image/webp");
  expect(Buffer.from(await own.arrayBuffer()).toString("ascii",8,12)).toBe("WEBP");
  expect((await get(result.url,"5".repeat(64))).status).toBe(200);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await get(result.url)).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  expect((await get(result.url.replace(scope.sessionId,other.sessionId))).status).toBe(404);
  removeFieldPhoto(other,result.photoId);
  expect((await get(result.url)).status).toBe(200);
  withShopDb(db=>{
    db.prepare("DELETE FROM b1_history_meta WHERE session=?").run(scope.sessionId);
    db.prepare("DELETE FROM b1_host_sessions WHERE id=?").run(scope.sessionId);
    expect(db.prepare("SELECT count(*) n FROM b1_field_photos").get()?.n).toBe(0);
  });
  expect((await get(result.url)).status).toBe(404);
},90_000);

it("拒绝伪造图片签名和被中止的请求，失败的轮次可清除已存图片",async()=>{
  const scope=thread();
  const fake=new File(["not a photo"],"店铺.png",{type:"image/png"});
  await expect(inspectFieldPhoto(scope,fake,"核查",new AbortController().signal)).rejects.toMatchObject({status:415});
  await expect(inspectFieldPhoto(scope,photo(),"已取消",AbortSignal.abort())).rejects.toThrow();
  const result=await inspectFieldPhoto(scope,photo(),"核查",new AbortController().signal);
  removeFieldPhoto(scope,result.photoId);
  expect((await get(result.url)).status).toBe(404);
},90_000);

it.skipIf(!live)("正式插件能够在合成价格牌上转录价格并定位区域",async()=>{
  const result=await inspectFieldPhoto(thread(),photo(),"核对午餐标牌的文字和价格",new AbortController().signal);
  expect(result.status).toBe("analyzed");
  expect(result.visibleText.join(" ")).toMatch(/59/);
  expect(result.observations.some(item=>item.box && item.box[2]>item.box[0])).toBe(true);
},90_000);

it("九 MiB 工作区原件保持字节不变，生成小图；损坏的另一张保留单项原因，取消和越权仍终止",async()=>{
  const scope={...thread(),shopName:"演示店",upstream:"local"};
  const pixels=await photo().arrayBuffer();
  const file=new File([pixels,new Uint8Array(9*1024*1024)],"门店大图.png",{type:"image/png"});
  const bad=new File(["not png"],"损坏文件.png",{type:"image/png"});
  const items=await Promise.all([file,bad].map(f=>saveWorkspaceUpload(scope.owner,scope.shop,{sessionId:scope.sessionId},f,"session",randomUUID())));
  const [large,broken]=getWorkspaceAttachments(scope.owner,scope.shop,{sessionId:scope.sessionId},items.map(x=>x.id));
  const exchange:HistoryExchange={question:"门头",answer:"",progress:[]};
  const rollback=vi.fn(), signal=new AbortController().signal;
  const failedReceipt=await prepareWorkspaceInput(broken,scope,"门头",exchange,rollback,signal);
  expect(failedReceipt).toContain("本次未能读取画面");
  const okReceipt=await prepareWorkspaceInput(large,scope,"门头",exchange,rollback,signal);
  expect(okReceipt).toContain("门店大图.png");
  expect(exchange.fieldEvidence?.[0]).toMatchObject({status:"unavailable",url:broken.item.url});
  expect(rollback).toHaveBeenCalledTimes(1);
  const normalized=exchange.fieldEvidence?.[1];
  expect(normalized?.kind).toBe("photo");
  if(normalized?.kind!=="photo")throw new Error("未产生视觉副本");
  const res=await get(normalized.url);expect(res.status).toBe(200);
  const normalizedBytes=Buffer.from(await res.arrayBuffer());
  expect(normalizedBytes.toString("ascii",8,12)).toBe("WEBP");
  expect(normalizedBytes.length).toBeLessThan(100000);
  const reread=getWorkspaceAttachments(scope.owner,scope.shop,{sessionId:scope.sessionId},[large.item.id])[0];
  expect(reread.bytes.equals(Buffer.from(await file.arrayBuffer()))).toBe(true);
  await expect(prepareWorkspaceInput(broken,scope,"",exchange,rollback,AbortSignal.abort())).rejects.toThrow();
  await expect(prepareWorkspaceInput(broken,{...scope,owner:"other"},"",exchange,rollback,signal)).rejects.toMatchObject({status:404});
},90_000);
