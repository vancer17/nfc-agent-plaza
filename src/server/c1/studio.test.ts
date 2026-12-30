// @vitest-environment node
/** 在独立 SQLite 库中验证经营授权、队列幂等与受控媒体接口。 */
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { collectReceipt, reconcileReceipts, supplyAsset } from "../../../scripts/c1-worker/receipts.mts";
import { bindProgress, preserveProgress } from "../../../scripts/c1-worker/checkpoints.mts";
import { inspectOutput, type Creation } from "../../../scripts/c1-worker/engine.mts";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST, DELETE } from "@/app/api/c1/studio/route";
import { GET as publication, PUT as savePublication } from "@/app/api/c1/studio/publication/route";
import { GET as listen, POST as music } from "@/app/api/c1/studio/music/route";
import { GET as media } from "@/app/api/c1/studio/media/route";
import type { StudioState } from "@/domain/c1/studio";
import { insertAsset, removeAsset, withLibrary } from "@/server/a2/library";
import { register } from "@/server/auth/accounts";
import { SESSION_COOKIE } from "@/server/merchant-context";
import { insertPhotoFile } from "@/server/shops/photo-files";
import { createShop, getShopByCard, saveShop, withShopDb } from "@/server/shops/store";
import { consumeAuthorization, quoteJob } from "./charges";
import { authorizedShop, claimJob, failJob, finishJob, heartbeat, jobHistory, jobMaterials, previewMaterials, recoverInterrupted, revisionContext } from "./jobs";
import { computedItems, generationReceipt, initializeStudio, type RenderInfo } from "./storage";

let root: string, card: string, cookie: string;
const origin = "http://127.0.0.1";
const headers = new Headers({host:"127.0.0.1", "x-plaza-local-peer":"1"});
const output: RenderInfo = { durationMs: 1200, width: 180, height: 320, editable: true,
  clips: [{ id:"clip1", assetId:"usr_first", startMs:0, endMs:1200, sourceStartMs:0, sourceEndMs:1200, label:"外景" }],
  subtitles: [{id:"label", text:"欢迎进店", startMs:100, endMs:900}] };

/** 创建不同经营点位，测试同一账号的门店隔离。 */
function createStore(name: string): string {
  const draft = createShop("owner", { name, category: "restaurant" });
  return saveShop("owner", draft.merchant.id, { ...draft, status: "active", enabledApps: ["a2"] }).cards[0].cardId;
}

/** 通过真实请求路径和登录会话发出指令。 */
function send(data?: object, id?: string, point = card, token = cookie): Promise<Response> {
  const params = new URLSearchParams({cardId: point});
  if (id) params.set("sessionId", id);
  const request = new Request(origin + "/api/c1/studio?" + params, {
    method: data ? "POST" : "GET", headers: {cookie: token}, body: data ? JSON.stringify(data) : undefined,
  });
  return data ? POST(request) : GET(request);
}

/** 按真实账号授权素材，不依赖演示站点。 */
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "c1-desk-"));
  vi.stubEnv("SHOP_DATA_DIR", join(root, "shops"));
  vi.stubEnv("A2_DATA_DIR", root);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "owner");
  vi.stubEnv("DEMO_CONTENT_OWNER", "content");
  card = createStore("体验店");
  const account = await register(headers, { username:"store-a",password:"test-only-secret",displayName:"经营者" });
  cookie = SESSION_COOKIE + "=" + account.token;
  insertAsset("content",{id:"usr_first",name:"外景",width:180,height:320,frames:36,kind:"video",bytes:16});
  withLibrary(/** 声明工作进程在线，供提交测试使用。 */ db => { initializeStudio(db); heartbeat(db); });
});

/** 每例独立数据库，测试结束清理文件与配置。 */
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, {recursive:true,force:true}); });

/** 相同请求回执丢失后重新发送，不能重复计入队列。 */
function prompt() {
  return {action:"create", requestId:randomUUID(), prompt:"做个门店短片", assetIds:["usr_first"], baseVersion:null};
}

/** 在路由层验证用户看到的状态，不从测试直接操作 UI 数据。 */
async function read(response: Promise<Response>): Promise<StudioState> {
  const res = await response;
  expect(res.status).toBe(200);
  return res.json();
}

/** 通过队列挂起配音报价，模拟创作进程给出的固定规格，不调用供应商。 */
async function quoteVoice(budgetFen = 0) {
  const id = (await read(send({...prompt(), prompt:"为片头配音"}))).session!.id;
  const job = withLibrary(claimJob)!;
  withLibrary(/** 金额及调用参数来自受控的后端工具。 */ db => quoteJob(db, job, {
    kind:"voice", description:"欢迎进店", costFen:40, currency:"CNY", spec:{voice:"test"},
  }, budgetFen, "voice"));
  const turn = (await read(send(undefined,id))).session!.turns[0];
  return { id, job, turn };
}

it("零额度须等待决定，不能修改金额、绕过或重复处理已放弃的报价", /** 放弃后不再排队。 */ async () => {
  const {id,job,turn} = await quoteVoice();
  expect(turn.status).toBe("confirming");
  expect(turn.quote).toEqual({ id:expect.any(String), kind:"voice", description:"欢迎进店", costFen:40, currency:"CNY" });
  const decision = { action:"approve", requestId:turn.requestId, quoteId:turn.quote!.id };
  expect((await send({...decision,costFen:1},id)).status).toBe(422);
  expect((await send({...decision,requestId:randomUUID()},id)).status).toBe(409);
  expect((await send({...decision,quoteId:randomUUID()},id)).status).toBe(409);
  expect((await send(prompt(),id)).status).toBe(409);
  expect(withLibrary(claimJob)).toBeNull();
  expect(withLibrary(/** 确认前没有授权。 */ db => consumeAuthorization(db,job))).toBeUndefined();
  const decline = {...decision,action:"decline"};
  expect((await read(send(decline,id))).session?.turns[0]).toMatchObject({status:"stopped"});
  expect((await send(decline,id)).status).toBe(409);
  expect((await send(decision,id)).status).toBe(409);
  expect(withLibrary(claimJob)).toBeNull();
});

it("同一账号跨作品累计额度，恰好够用可自动生成，超出后手动确认", /** 额度与浏览器会话无关。 */ async () => {
  const first = await quoteVoice(40);
  expect(first.turn.status).toBe("queued");
  expect(first.turn.quote).toBeUndefined();
  const job = withLibrary(claimJob)!;
  expect(job.id).toBe(first.job.id);
  const second = await quoteVoice(40);
  expect(second.id).not.toBe(first.id);
  expect(second.turn.status).toBe("confirming");
  expect(withLibrary(/** 尚未消费的授权也占用额度。 */ db => consumeAuthorization(db,job))).toMatchObject({costFen:40});
  withLibrary(recoverInterrupted);
  expect(withLibrary(claimJob)).toBeNull();
  expect((await quoteVoice(40)).turn.status).toBe("confirming");
});

it("只有所属账号可确认一次，生成配音按版本鉴权并可恢复续改", /** 从确认到续改均走业务接口。 */ async () => {
  const {id,turn} = await quoteVoice();
  const other = await register(headers,{username:"store-b",password:"test-only-secret",displayName:"另一经营者"});
  const otherCookie = SESSION_COOKIE + "=" + other.token;
  const decision = {action:"approve", requestId:turn.requestId, quoteId:turn.quote!.id};
  expect((await send(decision,id,card,otherCookie)).status).toBe(404);
  expect((await read(send(decision,id))).session?.turns[0].status).toBe("queued");
  expect((await send(decision,id)).status).toBe(409);
  expect((await send({...decision,action:"decline"},id)).status).toBe(409);
  const job = withLibrary(claimJob)!;
  const paid = withLibrary(/** 确认后恢复原规格。 */ db => consumeAuthorization(db,job))!;
  expect(paid).toMatchObject({costFen:40,spec:{voice:"test"}});
  expect(withLibrary(/** 不重复向供应商提交。 */ db => consumeAuthorization(db,job))).toBeUndefined();
  const item = { id:paid.assetId, name:"片头配音", kind:"voice" as const, durationMs:900 };
  const directory = join(root,"c1",job.id,"generated");
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,item.id+".wav"),"12345678");
  withLibrary(/** 成片记录可引用的生成素材。 */ db => finishJob(db,job,"已配音",{...output,generated:[item]}));
  const voice = (await read(send(undefined,id))).session!.versions[0].generated![0];
  const audio = await media(new Request(origin+voice.url,{headers:{cookie,range:"bytes=2-5"}}));
  expect(audio.status).toBe(206);
  expect(audio.headers.get("content-type")).toBe("audio/wav");
  expect(await audio.text()).toBe("3456");
  expect((await media(new Request(origin+voice.url,{headers:{cookie:otherCookie}}))).status).toBe(404);
  expect((await media(new Request(origin+voice.url))).status).toBe(401);
  const reference = {kind:"generated",version:1,id:item.id};
  await read(send({...prompt(),prompt:"去掉这段配音",assetIds:[],baseVersion:1,reference},id));
  const next = withLibrary(claimJob)!;
  const context = withLibrary(/** 续改获得原版素材，无需重新生成。 */ db => revisionContext(db,next));
  expect(context.generated).toEqual([item]);
  expect(JSON.parse(context.reference!)).toMatchObject(reference);
  withLibrary(/** 新版移除配音。 */ db => finishJob(db,next,"已移除",output));
  const wrong = new URL(voice.url,origin);
  wrong.searchParams.set("version","2");
  expect((await media(new Request(wrong,{headers:{cookie}}))).status).toBe(404);
  expect((await send({...prompt(),baseVersion:2,reference:{...reference,version:2}},id)).status).toBe(422);
  const restored = (await read(send({action:"branch",version:1},id))).session!;
  expect(restored.baseVersion).toBe(1);
  expect(restored.versions[0].generated).toEqual([voice]);
});

it("禁止匿名或跨店读写，无法猜测素材编号，离线时不接受收费任务", async () => {
  expect((await send(undefined,undefined,card,"")).status).toBe(401);
  expect((await send({...prompt(),assetIds:["usr_missing"]})).status).toBe(404);
  expect((await send({...prompt(),assetIds:[],previewVersion:1})).status).toBe(404);
  expect((await read(send())).sessions).toEqual([]);
  const session = (await read(send(prompt()))).session!;
  const another = createStore("其他门店");
  expect((await send(undefined, session.id, another)).status).toBe(404);
  expect((await send(prompt(),session.id,another)).status).toBe(404);
  withLibrary(/** 模拟心跳过期。 */ db => db.exec("UPDATE c1_worker SET heartbeat=1"));
  expect((await send(prompt())).status).toBe(503);
  expect((await read(send())).ready).toBe(false);
});

it("请求只入库一次，跨端刷新读同一份产物，下载、拖动和预览均检查归属", async () => {
  const action = prompt();
  const session = (await read(send(action))).session!;
  expect((await read(send(action))).session?.id).toBe(session.id);
  expect((await send({...action,prompt:"另一项任务"})).status).toBe(409);
  expect(session.assets[0].url).toContain("contentScope=merchant");
  expect((await send(prompt(),session.id)).status).toBe(409);
  const job = withLibrary(claimJob)!;
  expect(withShopDb(/** 独立工作进程核验当前商户。 */ db => authorizedShop(db,job))).toBe(true);
  expect(withLibrary(/** 任务只取得选中素材。 */ db => jobMaterials(db,job))).toHaveLength(1);
  expect(withLibrary(claimJob)).toBeNull();
  const directory = join(root, "c1", job.id);
  mkdirSync(directory, {recursive:true});
  writeFileSync(join(directory,"video.mp4"), Buffer.from("12345678"));
  expect(withLibrary(/** 回写生成结果。 */ db => finishJob(db,job,"已完成",output))).toBe(true);
  const current = (await read(send(undefined,session.id))).session!;
  expect(current).toMatchObject({baseVersion:1,adoptedVersion:null});
  const version = current.versions[0];
  const video = await media(new Request(origin+version.downloadUrl,{headers:{cookie,range:"bytes=2-5"}}));
  expect(video.status).toBe(206);
  expect(video.headers.get("content-disposition")).toContain("v1.mp4");
  expect(await video.text()).toBe("3456");
  expect((await media(new Request(origin+version.url))).status).toBe(401);
  const wrong = new URL(version.url, origin);
  wrong.searchParams.set("cardId",createStore("分店"));
  expect((await media(new Request(wrong,{headers:{cookie}}))).status).toBe(404);
});

it("停止与交付并发时保留停止结果，进程异常重启不重复发往模型", async () => {
  const action = prompt(), id = (await read(send(action))).session!.id;
  const job = withLibrary(claimJob)!;
  await read(send({action:"stop",requestId:action.requestId},id));
  expect(withLibrary(/** 不能复活停止的任务。 */ db => finishJob(db, job, "完成", output))).toBe(false);
  await read(send(prompt(),id));
  withLibrary(claimJob);
  withLibrary(recoverInterrupted);
  const state = await read(send(undefined,id));
  expect(state.session?.turns).toMatchObject([{status:"stopped"},{status:"failed"}]);
  expect(state.session?.versions).toEqual([]);
  expect(withLibrary(claimJob)).toBeNull();
});

it("历史稿续改与采用分离，绑定字幕、镜头、原片和父版本，拒绝过期或无效引用", async () => {
  const id = (await read(send(prompt()))).session!.id;
  const first = withLibrary(claimJob)!;
  withLibrary(/** 写入第一版成片。 */ db => finishJob(db,first,"初稿",output));
  const adopted = await read(send({action:"adopt",version:1},id));
  expect(adopted.session).toMatchObject({adoptedVersion:1,baseVersion:1});
  expect((await send(prompt(),id)).status).toBe(409);
  const second = {...prompt(),prompt:"改片尾字幕",assetIds:[],baseVersion:1,reference:{version:1,kind:"subtitle",id:"label"}};
  expect((await send({...second,reference:{...second.reference,id:"unknown"}},id)).status).toBe(422);
  await read(send(second,id));
  const next = withLibrary(claimJob)!;
  const source = withLibrary(/** 使用真实的队列还原局部引用。 */ db => revisionContext(db,next));
  expect(source.base).toEqual({id:first.id,version:1});
  expect(JSON.parse(source.reference!)).toMatchObject({text:"欢迎进店",kind:"subtitle",startMs:100,endMs:900,version:1});
  withLibrary(/** 写入第二版成片。 */ db => finishJob(db,next,"片尾已改",output));
  expect((await read(send(undefined,id))).session).toMatchObject({adoptedVersion:1,baseVersion:2});
  await read(send({action:"adopt",version:2},id));
  const branch = await read(send({action:"branch",version:1},id));
  expect(branch.session).toMatchObject({adoptedVersion:2,baseVersion:1});
  await read(send({...prompt(),baseVersion:1,reference:{kind:"clip",version:1,id:"clip1"}},id));
  const third = withLibrary(claimJob)!;
  const refs = withLibrary(/** 读取当前版本之外可以引用的其他稿件。 */ db => revisionContext(db,third));
  expect(refs.previous).toEqual([{version:2,id:next.id}]);
  expect(JSON.parse(refs.reference!)).toMatchObject({startMs:0,endMs:1200,assetId:"usr_first"});
  withLibrary(/** 从第一版分支，不覆盖第二版。 */ db => finishJob(db,third,"已生成新稿",output));
  const state = await read(send(undefined,id));
  expect(state.session).toMatchObject({adoptedVersion:2,baseVersion:3,
    versions:[{version:1,parentVersion:null},{version:2,parentVersion:1},{version:3,parentVersion:1}]});
  await read(send({...prompt(),baseVersion:3},id));
  const question = withLibrary(claimJob)!;
  withLibrary(/** 追问不会新增空版本。 */ db => finishJob(db,question,"需要怎样的特写？"));
  expect((await read(send(undefined,id))).session?.versions).toHaveLength(3);
});

it("锁定工作台原片，移除本人已结束的作品后释放引用并保留当日生成用量", /** 模拟同一账号创建的两件不同作品。 */ async () => {
  const {id,turn} = await quoteVoice();
  /** 带实际经营点位发出删除请求。 */
  function erase(point = card, from = origin): Promise<Response> {
    return DELETE(new Request(origin + "/api/c1/studio?cardId=" + point + "&sessionId=" + id, {
      method:"DELETE", headers:{cookie,origin:from},
    }));
  }
  expect((await erase()).status).toBe(409);
  await read(send({action:"approve", requestId:turn.requestId,quoteId:turn.quote!.id},id));
  expect((await erase()).status).toBe(409);
  const job = withLibrary(claimJob)!;
  expect(/** 另一个账号不能探测使用者。 */ () => removeAsset("other", "usr_first")).toThrow("找不到");
  expect(/** 旧素材库删除不能破坏正在处理的工程。 */ () => removeAsset("content", "usr_first")).toThrow("内容工作台");
  withLibrary(/** 确认后已请求供应商的费用不可因删除而回退。 */ db => {
    consumeAuthorization(db,job);
    finishJob(db,job,"完成",output);
  });
  const folder = join(root,"c1",job.id);
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,"video.mp4"),"fixture");
  expect((await erase(createStore("西街店"))).status).toBe(404);
  expect((await erase(card,"https://example.invalid")).status).toBe(403);
  expect(existsSync(folder)).toBe(true);
  expect((await erase()).status).toBe(204);
  expect(existsSync(folder)).toBe(false);
  expect((await send(undefined,id)).status).toBe(404);
  expect(removeAsset("content", "usr_first")).toContain("usr_first");
  insertAsset("content",{id:"usr_first",name:"新原片",width:180,height:320,frames:36,kind:"video",bytes:16});
  expect((await quoteVoice(40)).turn.status).toBe("confirming");
  expect(/** 第二件作品仍持有独立引用。 */ () => removeAsset("content","usr_first")).toThrow("内容工作台");
});

it("空白作品可以讨论创意，关闭再开仍能接着制作", /** 对话不要求原片也不占用版号。 */ async () => {
  const request = {...prompt(), assetIds:[], prompt:"给我两个拍摄方向", readOnly:true};
  const session = (await read(send(request))).session!;
  const job = withLibrary(claimJob)!;
  expect(withLibrary(/** 没有自动选择其他文件。 */ db => jobMaterials(db,job))).toEqual([]);
  expect(() => withLibrary(/** 即使引擎误返回成片也不能写入。 */ db => finishJob(db,job,"成片",output))).toThrow("只读");
  expect(() => withLibrary(/** 即使额度充足也不能报价。 */ db => quoteJob(db,job,{
    kind:"voice",description:"示例",spec:{},currency:"CNY",costFen:1,
  }, 100))).toThrow("只读");
  withLibrary(/** 真实保存长脚本。 */ db => finishJob(db,job,"脚本".repeat(1500)));
  const saved = (await read(send(undefined, session.id))).session!;
  expect(saved.versions).toHaveLength(0);
  expect(saved.turns[0]).toMatchObject({reply:"脚本".repeat(1500), readOnly:true});
  expect((await read(send(prompt(), session.id))).session?.turns).toHaveLength(2);
});

it("点评历史稿使用正在看的版本，不修改当前基础稿", /** 授权工作进程定位只读文件和精确时间引用。 */ async () => {
  const session = (await read(send(prompt()))).session!;
  const first = withLibrary(claimJob)!;
  withLibrary(/** 先出两版。 */ db => finishJob(db,first,"一",output));
  await read(send({...prompt(),baseVersion:1},session.id));
  const second = withLibrary(claimJob)!;
  withLibrary(/** 第二版使用不同字幕。 */ db => finishJob(db,second,"二",{...output,subtitles:[]}));
  const review = {...prompt(),baseVersion:2,previewVersion:1,readOnly:true,assetIds:[],
    reference:{kind:"subtitle",version:1,id:"label"}};
  expect((await send({...review,previewVersion:3},session.id)).status).toBe(404);
  const state = await read(send(review,session.id));
  expect(state.session?.turns.at(-1)?.previewVersion).toBe(1);
  const job = withLibrary(claimJob)!;
  const context = withLibrary(/** 快照不进入只读点评。 */ db => revisionContext(db,job));
  expect(context.preview).toEqual({id:first.id,version:1,durationMs:1200});
  expect(context.base).toBeUndefined();
  expect(JSON.parse(context.reference!)).toMatchObject({version:1,text:"欢迎进店"});
  withLibrary(/** 时间引用保留在回复中。 */ db => finishJob(db,job,"[00:00] 建议换个开头"));
  expect((await read(send(undefined,session.id))).session).toMatchObject({baseVersion:2, adoptedVersion:null});
  await read(send({...prompt(),baseVersion:2,previewVersion:2},session.id));
  const next = withLibrary(claimJob)!;
  expect(withLibrary(/** 只恢复历史点评当时的字幕，不会把旧版选区套到本轮。 */ db => jobHistory(db,next)).at(-1))
    .toMatchObject({context:{previewVersion:1,baseVersion:2,reference:{kind:"subtitle",version:1,id:"label",text:"欢迎进店",startMs:100}}});
  expect(withLibrary(/** 本轮未引用任何片段。 */ db => revisionContext(db,next)).reference).toBeUndefined();
});

it("店照复用当前出片授权，撤权后旧引用不能再次送入引擎", /** 只选本轮不会携带历史稿。 */ async () => {
  const store = getShopByCard(card)!;
  const photo = {id:"photo_"+randomUUID(),uploadedAt:new Date().toISOString(),visible:false,cover:false,
    category:"other",itemId:null,caption:"门店图标",takenOn:"",a2Enabled:true,a2Role:"logo"};
  withShopDb(/** 完整走授权和配置保存。 */ db => insertPhotoFile(db,store.merchant.id,photo.id,400,photo.uploadedAt));
  const next = saveShop("owner",store.merchant.id,{...store,photos:[photo]});
  expect((await read(send())).shopPhotos).toMatchObject([{logo:true,id:photo.id}]);
  expect((await send({...prompt(),assetIds:[photo.id]},undefined,createStore("分店"))).status).toBe(404);
  const id = (await read(send(prompt()))).session!.id;
  const first = withLibrary(claimJob)!;
  withLibrary(/** 先提交已用其他原片的版本。 */ db => finishJob(db,first,"第一版",output));
  const input = {...prompt(),onlySelected:true,assetIds:[photo.id],baseVersion:1};
  expect((await send({...input,previewVersion:1},id)).status).toBe(422);
  const state = await read(send(input,id));
  expect(state.session?.assets).toHaveLength(2);
  const job = withLibrary(claimJob)!;
  expect(withLibrary(/** 限定输入不读原快照。 */ db => revisionContext(db,job)).base).toBeUndefined();
  expect(withLibrary(/** 只选本轮时不带先前点评或引用。 */ db => jobHistory(db,job))).toEqual([]);
  /** 以独立队列和门店库还原实际获准文件。 */
  function files() {
    return withLibrary(/** 获取作品范围。 */ db => withShopDb(/** 获取当前用途。 */ shops => jobMaterials(db,job,shops)));
  }
  expect(files()).toMatchObject([{id:photo.id,logo:true}]);
  const item = {id:"c-"+randomUUID(),name:"品牌角标",kind:"decoration" as const,width:80,height:80};
  const folder = join(root,"c1",job.id,"generated");
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,item.id+".png"),"test-file");
  withLibrary(/** 只交付候选，需跟随品牌原件撤权。 */ db => finishJob(db,job,"候选",undefined,{candidates:[item]}));
  const candidate = (await read(send(undefined,id))).session!.turns.at(-1)!.candidates![0];
  expect((await media(new Request(origin+candidate.url,{headers:{cookie}}))).status).toBe(200);
  saveShop("owner",store.merchant.id,{...next,photos:[{...photo,a2Enabled:false}]});
  expect(files).toThrow("撤回");
  expect((await media(new Request(origin+candidate.url,{headers:{cookie}}))).status).toBe(404);
  expect((await read(send(undefined,id))).session!.turns.at(-1)!.candidates).toBeUndefined();
  expect((await read(send(undefined,id))).session?.assets).toHaveLength(1);
});

it("发布准备只影响预览稿，冲突时保留手改，SRT 使用本版毫秒时间", /** 已采用稿与预览稿独立。 */ async () => {
  const id = (await read(send(prompt()))).session!.id;
  const a = withLibrary(claimJob)!;
  withLibrary(/** 第一版不含字幕。 */ db => finishJob(db,a,"一",{...output,subtitles:[]}));
  await read(send({action:"adopt",version:1},id));
  await read(send({...prompt(),baseVersion:1},id));
  const b = withLibrary(claimJob)!;
  withLibrary(/** 第二版有字幕。 */ db => finishJob(db,b,"二",output));
  const state = (await read(send(undefined,id))).session!;
  const draft = {title:"片名",xhs:"小红书",moments:"朋友圈",coverMs:500,candidates:[100,700],showTitle:true};
  /** 对同一作品的不同版本发起读写。 */
  const url = (version:number):string => origin+"/api/c1/studio/publication?cardId="+card+"&sessionId="+id+"&version="+version;
  /** 模拟已经在两个窗口打开同一版。 */
  const save = (coverMs:number) => savePublication(new Request(url(2),{method:"PUT",headers:{cookie},
    body:JSON.stringify({revision:0,draft:{...draft,coverMs}})}));
  expect((await save(1200)).status).toBe(422);
  expect((await save(500)).status).toBe(200);
  expect((await save(600)).status).toBe(409);
  expect((await publication(new Request(url(2)))).status).toBe(401);
  expect(await (await publication(new Request(url(1),{headers:{cookie}}))).json()).toEqual({revision:0,draft:null});
  const gen = {...prompt(),baseVersion:2,previewVersion:2,assetIds:[],publish:true};
  expect((await send(gen,id)).status).toBe(422);
  await read(send({...gen,readOnly:true},id));
  const job = withLibrary(claimJob)!;
  withLibrary(/** 建议单独保存，不能替换已编辑内容。 */ db =>
    finishJob(db,job,"发布建议",undefined,{publication:{...draft,title:"建议标题"}}));
  const session = (await read(send(undefined,id))).session!;
  expect(session.versions).toHaveLength(2);
  expect(session.turns.at(-1)?.publication?.title).toBe("建议标题");
  expect(await (await publication(new Request(url(2),{headers:{cookie}}))).json()).toEqual({revision:1,draft});
  const files = state.versions.map(/** 绑定两份成片的字幕。 */ v => new Request(origin+v.url+"&format=srt",{headers:{cookie}}));
  expect((await media(files[0])).status).toBe(404);
  expect(await (await media(files[1])).text()).toContain("00:00:00,100 --> 00:00:00,900\r\n欢迎进店");
});

it("转写不改变版号，删句仅接受这版原顺序的句子标识", /** 不允许客户端伪造时长和删段范围。 */ async () => {
  const id = (await read(send(prompt()))).session!.id;
  const first = withLibrary(claimJob)!;
  withLibrary(/** 原片无独立字幕。 */ db => finishJob(db,first,"一",{...output,subtitles:[]}));
  const preview = {...prompt(),baseVersion:1,previewVersion:1,assetIds:[]};
  const ask = {...preview,readOnly:true,speech:{action:"transcribe"}};
  expect((await send({...preview,transcriptVersion:1},id)).status).toBe(422);
  await read(send(ask,id));
  const job = withLibrary(claimJob)!;
  const transcript = [{id:"speech-1",text:"大家好",startMs:20,endMs:520},{id:"speech-2",text:"来看看",startMs:630,endMs:998}];
  withLibrary(/** 模拟经过工作进程校验的结果。 */ db => finishJob(db,job,"已识别",undefined,{transcript}));
  const session = (await read(send(undefined,id))).session!;
  expect(session.versions).toHaveLength(1);
  expect(session.versions[0].transcript).toEqual(transcript);
  const file = await media(new Request(origin+session.versions[0].url+"&format=srt",{headers:{cookie}}));
  expect(await file.text()).toContain("00:00:00,630 --> 00:00:00,998");
  expect((await send({...ask,requestId:randomUUID()},id)).status).toBe(409);
  expect((await send({...preview,transcriptVersion:2,requestId:randomUUID()},id)).status).toBe(422);
  expect((await send({...prompt(),baseVersion:1,onlySelected:true,transcriptVersion:1},id)).status).toBe(422);
  await read(send({...preview,readOnly:true,requestId:randomUUID(),transcriptVersion:1},id));
  const attached = withLibrary(claimJob)!;
  withLibrary(/** 只有当轮选定的版本可以携带转写。 */ db => {
    expect(previewMaterials(db,attached)).toMatchObject({transcript,timeline:{clips:output.clips,subtitles:[]}});
    finishJob(db,attached,"口播已读");
  });
  await read(send({...preview,readOnly:true,requestId:randomUUID()},id));
  const discuss = withLibrary(claimJob)!;
  withLibrary(/** 历史只有对话，未授权的本地识别正文不能随上下文重发。 */ db => {
    expect(previewMaterials(db,discuss)?.transcript).toBeUndefined();
    expect(JSON.stringify(jobHistory(db,discuss))).not.toContain("大家好");
    finishJob(db,discuss,"这次只看时间线");
  });
  /** 只传改动后的文字和删除状态。 */
  const edit = (lines:object[]) => send({...preview,requestId:randomUUID(),speech:{action:"edit",lines}},id);
  const one = {id:"speech-1",text:"大家好",deleted:true}, two = {id:"speech-2",text:"来看一看"};
  expect((await edit([{...one,startMs:0},two])).status).toBe(422);
  expect((await edit([two,one])).status).toBe(422);
  expect((await edit([one,{...two,deleted:true}])).status).toBe(422);
  expect((await edit([one,two])).status).toBe(200);
});

it("只有用户确认的音乐能用于本作品，试听、续改和删除逐次验证归属", /** 通过真实 FFmpeg 归一化无声 WAV。 */ async () => {
  const id = (await read(send(prompt()))).session!.id;
  const first = withLibrary(claimJob)!;
  withLibrary(/** 两个作品归属于同一店铺。 */ db => finishJob(db,first,"一",output));
  const other = (await read(send(prompt()))).session!.id;
  const second = withLibrary(claimJob)!;
  withLibrary(/** 准备另一个可编辑版本。 */ db => finishJob(db,second,"二",output));
  const url = origin+"/api/c1/studio/music?cardId="+card+"&sessionId="+id;
  /** 一秒单声道静音。测试只需要合法容器，不包含任何音乐。 */
  function file(allowed:boolean):Request {
    const wave = Buffer.alloc(16044);
    wave.write("RIFF"); wave.writeUInt32LE(16036,4); wave.write("WAVEfmt ",8); wave.writeUInt32LE(16,16);
    wave.writeUInt16LE(1,20); wave.writeUInt16LE(1,22); wave.writeUInt32LE(8000,24); wave.writeUInt32LE(16000,28);
    wave.writeUInt16LE(2,32); wave.writeUInt16LE(16,34); wave.write("data",36); wave.writeUInt32LE(16000,40);
    const form = new FormData();
    form.append("file",new Blob([new Uint8Array(wave)],{type:"audio/wav"}),"静音.wav");
    if (allowed) form.append("authorized","true");
    return new Request(url,{method:"POST",headers:{cookie},body:form});
  }
  expect((await music(file(false))).status).toBe(422);
  const response = await music(file(true));
  expect(response.status).toBe(200);
  const track = await response.json();
  expect(track.durationMs).toBe(1000);
  expect((await read(send(undefined,id))).session?.music).toMatchObject([track]);
  expect((await listen(new Request(origin+track.url.replace(id,other),{headers:{cookie}}))).status).toBe(404);
  expect((await listen(new Request(origin+track.url,{headers:{cookie,range:"bytes=0-3"}}))).status).toBe(206);
  const action = {...prompt(),baseVersion:1,assetIds:[],previewVersion:1,
    sound:{musicId:track.id,denoise:false,normalize:false,duck:true,volume:15}};
  expect((await send(action,other)).status).toBe(404);
  const preview = {...action, requestId:randomUUID(), soundPreview:true};
  expect((await send({...preview,sound:undefined},id)).status).toBe(422);
  for (const change of [{offsetMs:1000},{startMs:1200},{endMs:1500},{fadeInMs:700,fadeOutMs:550},
    {levels:[{startMs:0,endMs:250,volume:10},{startMs:240,endMs:500,volume:25}]}]) {
    expect((await send({...preview,sound:{...action.sound,...change}},id)).status).toBe(422);
  }
  await read(send(preview,id));
  const job = withLibrary(claimJob)!;
  mkdirSync(join(root,"c1",job.id),{recursive:true});
  writeFileSync(join(root,"c1",job.id,"video.mp4"),"sample");
  withLibrary(/** 通过验片后试听只生成授权地址。 */ db => finishJob(db,job,"试听",{...output,sound:action.sound}));
  const session = (await read(send(undefined,id))).session!;
  expect(session.versions).toHaveLength(1);
  expect(session.baseVersion).toBe(1);
  expect(session.mix).toMatchObject({version:1,sound:action.sound});
  const previewUrl = origin + session.mix!.url;
  expect((await media(new Request(previewUrl,{headers:{cookie}}))).status).toBe(200);
  expect((await media(new Request(previewUrl.replace(id,other),{headers:{cookie}}))).status).toBe(404);
  expect((await media(new Request(previewUrl+"&download=1",{headers:{cookie}}))).status).toBe(400);
  await read(send({...preview,requestId:randomUUID()},id));
  const latest = withLibrary(claimJob)!;
  withLibrary(/** 新试听替换旧地址，不改变版本号。 */ db => finishJob(db,latest,"重听",{...output,sound:action.sound}));
  expect((await media(new Request(previewUrl,{headers:{cookie}}))).status).toBe(404);
  expect((await send(action,id)).status).toBe(200);
  await read(send({action:"stop",requestId:action.requestId},id));
  const deleted = await DELETE(new Request(url.replace("/music?","?"),{method:"DELETE",headers:{cookie}}));
  expect(deleted.status).toBe(204);
  expect(existsSync(join(root,"c1","music",id))).toBe(false);
  expect((await listen(new Request(origin+track.url,{headers:{cookie}}))).status).toBe(404);
});

it("独立素材先于成片保存，中断后重建回执并跨轮复用，删除作品同时清理", /** 模拟已落盘但尚未写入 SQLite 时断电。 */ async () => {
  const {id} = await quoteVoice(40);
  const job = withLibrary(claimJob)!;
  const paid = withLibrary(/** 消费一次真实授权记录。 */ db => consumeAuthorization(db,job))!;
  const charge = paid.assetId.slice(2);
  const dir = join(root,"c1","receipts",id,charge);
  const item = {id:paid.assetId,name:"测试配音.wav",kind:"voice" as const,durationMs:1000};
  mkdirSync(join(dir,"generated"),{recursive:true});
  writeFileSync(join(dir,"generated",item.id+".wav"),"test-audio");
  writeFileSync(join(dir,"result.json"),JSON.stringify({generated:[item]}));
  const db = new DatabaseSync(join(root,"library.sqlite"));
  try {
    db.prepare("INSERT INTO c1_generations(charge) VALUES (?)").run(charge);
    await reconcileReceipts(db,join(root,"c1"));
    recoverInterrupted(db);
    expect(generationReceipt(db,id,item.id)?.asset).toEqual(item);
    const recovery = (await read(send(undefined,id))).session!.turns[0].recovery!;
    expect(recovery.asset).toMatchObject(item);
    const url = origin+recovery.asset!.url;
    expect((await media(new Request(url))).status).toBe(401);
    expect(await (await media(new Request(url,{headers:{cookie}}))).text()).toBe("test-audio");
    const other = (await read(send(prompt()))).session!.id;
    const unrelated = claimJob(db)!;
    finishJob(db,unrelated,"讨论");
    expect((await media(new Request(url.replace(id,other),{headers:{cookie}}))).status).toBe(404);
    const retry = {...prompt(),resumeAssetId:item.id};
    expect((await send(retry,other)).status).toBe(404);
    expect((await send({...retry,readOnly:true},id)).status).toBe(422);
    await read(send(retry,id));
    const next = claimJob(db)!;
    expect(consumeAuthorization(db,next)).toBeUndefined();
    const input: Creation = {outputDir:join(root,"c1",next.id),prompt:"续剪",assets:[],selectedAssetIds:[],history:[]};
    // 复用测试没有可用模型或 Python 路径，调用供应商会直接失败。
    await supplyAsset(db,join(root,"c1"),{home:"",scripts:"",environment:{NODE_ENV:"test"}},id,input,item.id,
      AbortSignal.timeout(2000), /** 只验证产物，不收集进度文案。 */ () => {});
    expect(input.generated).toMatchObject([item]);
    expect(input.approved?.assetId).toEqual(item.id);
    finishJob(db,next,"时间线编排失败。",undefined,{failure:{stage:"plan_timeline_pro",reason:"execution"}});
    const failed = (await read(send(undefined,id))).session!.turns.at(-1)!;
    expect(failed.reply).toContain("时间线编排失败");
    expect(failed.recovery?.asset).toMatchObject(item);
    await read(send({...retry,requestId:randomUUID(),prompt:"继续"},id));
    const resumed = claimJob(db)!;
    expect(consumeAuthorization(db,resumed)).toBeUndefined();
    const reused:Creation = {outputDir:join(root,"c1",resumed.id),prompt:"继续",assets:[],selectedAssetIds:[],history:[]};
    await supplyAsset(db,join(root,"c1"),{home:"",scripts:"",environment:{NODE_ENV:"test"}},id,reused,item.id,
      AbortSignal.timeout(2000),vi.fn());
    expect(reused.generated).toMatchObject([item]);
    finishJob(db,resumed,"原素材剪辑完成",{...output,generated:[item]});
    const saved = (await read(send(undefined,id))).session!.versions[0].generated![0];
    expect(await (await media(new Request(origin+saved.url,{headers:{cookie}}))).text()).toBe("test-audio");
    expect(db.prepare("SELECT count(*) AS n FROM c1_charges").get()?.n).toBe(1);
    const removed = await DELETE(new Request(origin+"/api/c1/studio?cardId="+card+"&sessionId="+id,{method:"DELETE",headers:{cookie}}));
    expect(removed.status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expect(db.prepare("SELECT count(*) AS n FROM c1_generations").get()?.n).toBe(0);
    expect((await media(new Request(url,{headers:{cookie}}))).status).toBe(404);
  } finally { db.close(); }
});

/** 通过原队列领取一次视频生成授权，建立可模拟中断及重启的独立回执目录。 */
async function authorizeTransition() {
  const id = (await read(send(prompt()))).session!.id;
  const first = withLibrary(claimJob)!;
  withLibrary(/** 自动额度内登记测试任务。 */ db => quoteJob(db,first,{
    kind:"transition",costFen:1,currency:"CNY",description:"测试衔接",spec:{},
  },1,"transition"));
  const job = withLibrary(claimJob)!;
  const paid = withLibrary(/** 这次授权只能使用一次。 */ db => consumeAuthorization(db,job))!;
  const dir = join(root,"c1","receipts",id,paid.assetId.slice(2));
  mkdirSync(dir,{recursive:true});
  withLibrary(/** 模拟工作进程已进入生成步骤。 */ db => {
    db.prepare("INSERT INTO c1_generations(charge) VALUES(?)").run(paid.assetId.slice(2));
  });
  return {id,job,paid,dir};
}

it("原单已有任务号但尚未建立轮询，重启后原轮和手动续查轮都能继续且不重复消费",
  /** 模拟三次中断，最后一次发生在已取回画面但未完成成片时。 */ async () => {
    const {id,job,paid,dir} = await authorizeTransition();
    const db = new DatabaseSync(join(root,"library.sqlite"));
    try {
      writeFileSync(join(dir,"provider.json"),JSON.stringify({taskId:"provider-ticket"}));
      await reconcileReceipts(db,join(root,"c1"));
      recoverInterrupted(db);
      const active = claimJob(db)!;
      expect(active.id).toBe(job.id);
      const poll = db.prepare("SELECT * FROM c1_polls WHERE turn=?").get(active.id);
      expect(poll?.charge).toBe(paid.assetId.slice(2));
      recoverInterrupted(db);
      expect(db.prepare("SELECT * FROM c1_polls WHERE turn=?").get(active.id)).toEqual(poll);
      expect(consumeAuthorization(db,claimJob(db)!)).toBeUndefined();
      await read(send({action:"stop",requestId:job.request},id));
      recoverInterrupted(db);
      expect(claimJob(db)).toBeNull();
      await read(send({...prompt(),resumeAssetId:paid.assetId},id));
      const resumed = claimJob(db)!;
      recoverInterrupted(db);
      expect(claimJob(db)?.id).toBe(resumed.id);
      expect(db.prepare("SELECT charge FROM c1_polls").all()).toEqual([{charge:paid.assetId.slice(2)}]);
      expect(db.prepare("SELECT state FROM c1_charges").all()).toEqual([{state:"used"}]);
      db.prepare("UPDATE c1_generations SET asset=?").run(JSON.stringify({id:paid.assetId,kind:"transition"}));
      recoverInterrupted(db);
      expect(claimJob(db)).toBeNull();
      expect(db.prepare("SELECT 1 FROM c1_polls").get()).toBeUndefined();
    } finally { db.close(); }
  });

it("原供应商任务还在等待取回时，报价预留最后一个配乐位置", /** 确保恢复不会超出曲目上限。 */ async () => {
  const session = (await read(send(prompt()))).session!.id;
  const proposal = {kind:"music" as const,description:"器乐试听",currency:"CNY" as const,costFen:20,spec:{previewOnly:true}};
  withLibrary(/** 先交付十一首并保留一份未下载的回执。 */ db => {
    quoteJob(db,claimJob(db)!,proposal,20,"music");
    const job = claimJob(db)!;
    const order = consumeAuthorization(db,job)!;
    db.prepare("INSERT INTO c1_generations(charge,providerTask) VALUES(?,?)").run(order.assetId.slice(2),"pending");
    failJob(db,job,"稍后取回");
    for (let i=0;i<11;i++) db.prepare("INSERT INTO c1_music VALUES(?,?,?,?,?)").run("music_"+randomUUID(),session,"试听",1500,2000);
  });
  await read(send(prompt(),session));
  withLibrary(/** 已终止的供应商任务才释放位置。 */ db => {
    const job = claimJob(db)!;
    expect(/** 第十三首不能报价。 */ () => quoteJob(db,job,proposal,20)).toThrow("配乐数量已达上限");
    db.exec("UPDATE c1_generations SET providerFailure='FAILED'");
    quoteJob(db,job,proposal,20);
  });
});

it("供应商编号只在服务端恢复，未知状态不重提也不向前端返回票据", /** 不模拟付费网络调用。 */ async () => {
  const {id,job,paid,dir} = await authorizeTransition();
  const db = new DatabaseSync(join(root,"library.sqlite"));
  try {
    recoverInterrupted(db);
    const retry = {...prompt(),resumeAssetId:paid.assetId};
    expect((await send(retry,id)).status).toBe(404);
    writeFileSync(join(dir,"provider.json"),JSON.stringify({taskId:"ticket-secret"}));
    await reconcileReceipts(db,join(root,"c1"));
    // 已有任务的旧库没有失败列，升级时应保留原来的恢复能力。
    db.exec("ALTER TABLE c1_generations DROP COLUMN providerFailure");
    initializeStudio(db);
    const state = await read(send(undefined,id));
    expect(JSON.stringify(state)).not.toContain("ticket-secret");
    expect(state.session!.turns[0].recovery).toEqual({id:paid.assetId});
    expect(generationReceipt(db,id,paid.assetId)?.providerTask).toBe("ticket-secret");
    expect(claimJob(db)).toBeNull();
    const insert = db.prepare(`INSERT INTO c1_turns(id,session,owner,request,input,created,status)
      SELECT ?,session,owner,?,input,created,'completed' FROM c1_turns WHERE id=?`);
    for (let i=0; i<199; i++) insert.run(randomUUID(),randomUUID(),job.id);
    expect((await send(prompt(),id)).status).toBe(409);
    expect((await send({...retry,prompt:"另一个任务"},id)).status).toBe(409);
    expect((await send(retry,id)).status).toBe(200);
    const resumed = claimJob(db)!;
    finishJob(db,resumed,"素材已取回",output);
    expect((await send({...retry,baseVersion:1,requestId:randomUUID()},id)).status).toBe(409);
  } finally { db.close(); }
});

it.each(["FAILED","CANCELED"])("原视频任务明确 %s 后停止所有轮次的恢复，保留票据和已消费额度",
  /** 验证停止、进程重启和已排队的旧请求都不能对失败任务发起新查询。 */ async failure => {
    const {id,job,paid,dir} = await authorizeTransition();
    const db = new DatabaseSync(join(root,"library.sqlite"));
    const folder = join(root,"c1"), file = join(dir,"provider.json"), taskId = "original-secret";
    try {
      writeFileSync(file,JSON.stringify({taskId}));
      await collectReceipt(db,folder,id,paid.assetId);
      const stopped = await read(send({action:"stop",requestId:job.request},id));
      expect(stopped.session!.turns[0].recovery).toEqual({id:paid.assetId});
      const retry = {...prompt(),resumeAssetId:paid.assetId};
      await read(send(retry,id));
      const resumed = claimJob(db)!;
      expect(consumeAuthorization(db,resumed)).toBeUndefined();
      writeFileSync(file,JSON.stringify({taskId:"unrelated",failure}));
      await expect(collectReceipt(db,folder,id,paid.assetId)).rejects.toThrow("生成任务不匹配");
      expect(generationReceipt(db,id,paid.assetId)?.resumable).toBe(true);

      writeFileSync(file,JSON.stringify({taskId,failure}));
      if (failure === "CANCELED") {
        await read(send({action:"stop",requestId:resumed.request},id));
        await reconcileReceipts(db,folder);
      }
      const input: Creation = {outputDir:join(folder,resumed.id),prompt:"续剪",assets:[],selectedAssetIds:[],history:[]};
      await expect(supplyAsset(db,folder,{home:"",scripts:"",environment:{NODE_ENV:"test"}},id,input,paid.assetId,
        AbortSignal.timeout(2000),vi.fn())).rejects.toThrow("没有可恢复的生成任务");
      recoverInterrupted(db);
      // 迟到的旧版票据不能重新开放已结束的任务。
      writeFileSync(file,JSON.stringify({taskId}));
      await reconcileReceipts(db,folder);
      expect(generationReceipt(db,id,paid.assetId)).toMatchObject({providerTask:taskId,failure,resumable:false});
      const state = await read(send(undefined,id));
      expect(JSON.stringify(state)).not.toContain(taskId);
      expect(state.session!.turns).toHaveLength(2);
      for (const turn of state.session!.turns) {
        expect(turn.recovery).toBeUndefined();
        expect(turn.reply).toContain(failure === "FAILED" ? "生成失败" : "已取消");
      }
      expect((await send({...retry,requestId:randomUUID()},id)).status).toBe(409);
      expect(claimJob(db)).toBeNull();
      expect(db.prepare("SELECT state,cost FROM c1_charges").all()).toEqual([{state:"used",cost:1}]);

      // 如中断时本机已经交付完整媒体，恢复及下载仍以该文件为准。
      const item = {id:paid.assetId,name:"过渡.mp4",kind:"transition",durationMs:5000};
      mkdirSync(join(dir,"generated"));
      writeFileSync(join(dir,"generated",item.id+".mp4"),"test-video");
      writeFileSync(join(dir,"result.json"),JSON.stringify({generated:[item]}));
      writeFileSync(file,JSON.stringify({taskId,failure}));
      await reconcileReceipts(db,folder);
      await reconcileReceipts(db,folder);
      expect(generationReceipt(db,id,item.id)).toMatchObject({asset:item,resumable:true,providerTask:taskId});
      const recovered = (await read(send(undefined,id))).session!.turns[0].recovery!;
      expect(recovered.asset).toMatchObject(item);
    } finally { db.close(); }
  });

it("失败后继续能看到原换曲要求，自动额度不支付其他用途", async () => {
  const id = (await read(send({...prompt(),prompt:"换首配乐，别动镜头"}))).session!.id;
  const failed = withLibrary(claimJob)!;
  withLibrary(db => failJob(db,failed,"未能交付"));
  await read(send({...prompt(),prompt:"继续"},id));
  const next = withLibrary(claimJob)!;
  expect(withLibrary(db => jobHistory(db,next))).toMatchObject([
    {prompt:"换首配乐，别动镜头",context:{status:"failed"},reply:expect.stringContaining("未交付")},
  ]);
  withLibrary(db => quoteJob(db,next,{
    kind:"voice", description:"朗读文稿",costFen:1,currency:"CNY",spec:{},
  },1000,"decoration"));
  expect(withLibrary(claimJob)).toBeNull();
  expect((await read(send(undefined,id))).session!.turns.at(-1)?.status).toBe("confirming");
});

it("本地计算结果可独立预览、随版本复用及撤回，不计入供应商授权", /** 核对真实媒体、SQLite 和前端读取路径。 */ async () => {
  const id = (await read(send(prompt()))).session!.id;
  const first = withLibrary(claimJob)!;
  const outputDir = join(root,"c1",first.id);
  const create:Creation = {outputDir,history:[],assets:[],prompt:"先看角标",selectedAssetIds:[],outputLimit:4};
  const item = {kind:"decoration" as const,id:"c-"+randomUUID(),name:"角标",width:80,height:20};
  const dir = join(outputDir,"generated");
  mkdirSync(dir,{recursive:true});
  await sharp({create:{width:80,height:20,channels:4,background:{r:80,g:220,b:220,alpha:0.5}}})
    .png().toFile(join(dir,item.id+".png"));
  writeFileSync(join(outputDir,"result.json"),JSON.stringify({reply:"候选",candidates:[{...item,width:82}]}));
  await expect(inspectOutput(create)).rejects.toThrow("不一致");
  writeFileSync(join(outputDir,"result.json"),JSON.stringify({reply:"候选",candidates:[item]}));
  await expect(inspectOutput({...create,readOnly:true})).rejects.toThrow();
  const {extras,reply,info} = await inspectOutput(create);
  expect(info).toBeUndefined();
  withLibrary(/** 仅候选不会产生新稿。 */ db => finishJob(db,first,reply,info,extras));
  const session = (await read(send(undefined,id))).session!;
  expect(session.versions).toHaveLength(0);
  expect(session.baseVersion).toBeNull();
  const candidate = session.turns[0].candidates![0];
  expect(candidate).toMatchObject(item);
  const preview = await media(new Request(origin+candidate.url,{headers:{cookie}}));
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-type")).toBe("image/png");
  const copied = new URL(candidate.url,origin);
  copied.searchParams.set("cardId",createStore("另一家店"));
  expect((await media(new Request(copied,{headers:{cookie}}))).status).toBe(404);
  expect((await send({...prompt(),candidateId:item.id,onlySelected:true},id)).status).toBe(422);
  expect((await send({...prompt(),candidateId:item.id})).status).toBe(404);
  await read(send({...prompt(),candidateId:item.id},id));
  const second = withLibrary(claimJob)!;
  const context = withLibrary(/** 按作品取有权复用的候选。 */ db => revisionContext(db,second));
  expect(context.generated).toEqual([item]);
  expect(JSON.parse(context.reference!)).toEqual(item);
  withLibrary(/** 发布一份包含本地计算素材的版本。 */ db => finishJob(db,second,"完成",{...output,generated:[item]}));
  const firstVersion = (await read(send(undefined,id))).session!.versions[0];
  expect((await media(new Request(origin+firstVersion.generated![0].url,{headers:{cookie}}))).status).toBe(200);
  await read(send({...prompt(),baseVersion:1,onlySelected:true},id));
  const third = withLibrary(claimJob)!;
  withLibrary(/** 限定选片不挂载旧候选或其他稿件，不额外消费。 */ db => {
    expect(revisionContext(db,third).generated).toHaveLength(0);
    expect(db.prepare("SELECT 1 FROM c1_charges").get()).toBeUndefined();
    finishJob(db,third,"重新制作",output);
  });
  const restored = (await read(send({action:"branch",version:1},id))).session!;
  expect(restored.versions[0].generated![0]).toMatchObject(item);
  const deletion = await DELETE(new Request(origin+"/api/c1/studio?cardId="+card+"&sessionId="+id,{
    method:"DELETE",headers:{cookie,origin},
  }));
  expect(deletion.ok).toBe(true);
  expect(existsSync(dir)).toBe(false);
  expect((await media(new Request(origin+candidate.url,{headers:{cookie}}))).status).toBe(404);
});

it("等待云端期间允许别的作品出队，重启只查原任务，试听配乐不推进版本", async () => {
  const session = (await read(send(prompt()))).session!.id;
  const order = withLibrary(db => {
    const first = claimJob(db)!;
    quoteJob(db,first,{kind:"music",description:"器乐试听",currency:"CNY",costFen:20,
      spec:{previewOnly:true,model:"happyshrimp-2.0"}},20,"music");
    const active = claimJob(db)!;
    const ticket = consumeAuthorization(db, active)!;
    const id = ticket.assetId.slice(2);
    db.prepare("INSERT INTO c1_generations(charge,providerTask) VALUES(?,?)").run(id,"original");
    db.prepare("INSERT INTO c1_polls(turn,charge,due,deadline) VALUES(?,?,?,?)")
      .run(first.id,id,Date.now()+60000,Date.now()+300000);
    recoverInterrupted(db);
    expect(claimJob(db)).toBeNull();
    return ticket;
  });
  await read(send(prompt()));
  withLibrary(db => {
    const other = claimJob(db)!;
    expect(other.session).not.toBe(session);
    finishJob(db,other,"好了");
    db.exec("UPDATE c1_polls SET due=1");
  });
  const task = withLibrary(claimJob)!;
  expect(withLibrary(db=>consumeAuthorization(db,task))).toBeUndefined();
  const dir = join(root,"c1","receipts",session,order.assetId.slice(2));
  mkdirSync(join(dir,"generated"),{recursive:true});
  const file = {id:order.assetId,kind:"music",name:"试听",durationMs:1200};
  writeFileSync(join(dir,"generated",file.id+".m4a"),"dummy");
  writeFileSync(join(dir,"result.json"),JSON.stringify({generated:[file]}));
  const db = new DatabaseSync(join(root,"library.sqlite"));
  try {
    await collectReceipt(db,join(root,"c1"),session,order.assetId);
    await collectReceipt(db,join(root,"c1"),session,order.assetId);
    finishJob(db,task,"新配乐可试听");
    expect(db.prepare("SELECT estimatedNano FROM c1_usage").get()?.estimatedNano).toBe(200000000);
    const current = (await read(send(undefined,session))).session!;
    expect(current.baseVersion).toBeNull();
    expect(current.music).toHaveLength(1);
    expect(current.turns[0].candidates?.[0]).toMatchObject(file);
    await read(send({...prompt(),candidateId:file.id},session));
    const next = claimJob(db)!;
    expect(JSON.parse(revisionContext(db,next).reference!).id).toBe(current.music![0].id);
  } finally {db.close();}
});

it("创作说明随成片和对话保留，不能改变实际入轨或付费状态", /** 通过真实验片、任务提交和会话读取核对两类信息。 */ async () => {
  const session = (await read(send(prompt()))).session!.id;
  const job = withLibrary(claimJob)!;
  const outputDir = join(root,"c1",job.id);
  mkdirSync(outputDir,{recursive:true});
  execFileSync("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","color=s=180x320:d=1.2",
    "-c:v","libx264","-threads","1",join(outputDir,"video.mp4")]);
  writeFileSync(join(outputDir,"snapshot.json"),"{}");
  const request:Creation = {outputDir,assets:[{id:"usr_first",name:"外景",path:"sample.mp4"}],
    history:[],prompt:"做个门店短片",selectedAssetIds:["usr_first"]};
  const creativeNote = "从 [00:00] 的外景引出店内，留出片尾加配乐的空间。";
  const result = {...output,reply:"已购买配乐并加入视频。",creativeNote};
  writeFileSync(join(outputDir,"result.json"),JSON.stringify(result));
  const {reply,info} = await inspectOutput(request);
  expect(reply).toBe("1 个镜头 · 1 条字幕 · 无独立配乐");
  expect(info?.creativeNote).toBe(creativeNote);
  const sound = {denoise:false,normalize:false,duck:false,volume:0};
  expect((await inspectOutput({...request,sound})).info?.creativeNote).toBeUndefined();
  writeFileSync(join(outputDir,"result.json"),JSON.stringify({...result,creativeNote:{cost:1}}));
  expect((await inspectOutput(request)).info?.creativeNote).toBeUndefined();
  withLibrary(/** 保存验收通过的创作说明和真实回执。 */ db => finishJob(db,job,reply,info));
  const saved = (await read(send(undefined,session))).session!;
  expect(saved.versions[0].creativeNote).toBe(creativeNote);
  expect(saved.turns[0].reply).toBe(reply);
  expect(saved.turns[0].quote).toBeUndefined();
  await read(send({...prompt(),baseVersion:1,prompt:"按刚才的想法继续"},session));
  withLibrary(/** 后续创作能理解先前思路，不能依据模型自报认定配乐已经购买。 */ db => {
    const next = claimJob(db)!;
    const history = jobHistory(db,next);
    expect(history[0].reply).toContain(creativeNote);
    expect(history[0].reply).toContain(reply);
    expect(history[0].reply).not.toContain(result.reply);
    expect(db.prepare("SELECT 1 FROM c1_charges").get()).toBeUndefined();
  });
});

it("同批多稿不读取彼此的计算候选，已交付的候选仍计入总数且批次结束后可复用", /** 同时覆盖仅生成候选和带候选成片。 */ async () => {
  const id = (await read(send(prompt()))).session!.id;
  const common = {id:"c-"+randomUUID(),kind:"illustration" as const,name:"通用插图"};
  const promo = {...common,id:"c-"+randomUUID(),name:"促销插图"};
  const quality = {...common,id:"c-"+randomUUID(),name:"品质插图"};
  const base = withLibrary(claimJob)!;
  withLibrary(/** 制作母稿时同时交付一个共用候选。 */ db => finishJob(db,base,"母稿",output,{candidates:[common]}));
  await read(send({action:"variants",requestId:randomUUID(),baseVersion:1,
    items:[{direction:"促销"},{direction:"品质"},{direction:"介绍门店"}]},id));
  withLibrary(/** 真实串行队列只让每一稿看到之前的共同素材。 */ db => {
    const first = claimJob(db)!;
    expect(revisionContext(db,first).generated).toEqual([common]);
    finishJob(db,first,"先看促销图",undefined,{candidates:[promo]});
    const second = claimJob(db)!;
    expect(revisionContext(db,second).generated).toEqual([common]);
    finishJob(db,second,"品质稿",{...output,creativeNote:"品质方向",generated:[quality]},{candidates:[quality]});
    const third = claimJob(db)!;
    expect(revisionContext(db,third)).toMatchObject({generated:[common],previous:[]});
    expect(jobHistory(db,third)).toHaveLength(1);
    expect(computedItems(db,id)).toHaveLength(3);
    finishJob(db,third,"门店版",output);
  });
  await read(send({...prompt(),assetIds:[],baseVersion:1,candidateId:promo.id},id));
  withLibrary(/** 普通续作能显式选择同一作品先前各稿中的候选。 */ db => {
    const next = revisionContext(db,claimJob(db)!);
    expect(next.generated).toEqual([common,promo,quality]);
    expect(JSON.parse(next.reference!)).toEqual(promo);
  });
});

it("同父稿串行制作，失败继续，采用和续改独立，停止整组后忽略晚到结果", /** 真正操作任务表和接口。 */ async () => {
  const id = (await read(send(prompt()))).session!.id;
  const base = withLibrary(claimJob)!;
  withLibrary(/** 准备已采用稿。 */ db => finishJob(db,base,"母稿",output));
  await read(send({action:"adopt",version:1},id));
  const action = {action:"variants",requestId:randomUUID(),baseVersion:1,
    items:[{aspect:"16:9"},{aspect:"1:1",direction:"保留商品"},{direction:"剪得活泼些"}]};
  expect((await send({...action,items:[{},{}]},id)).status).toBe(422);
  expect((await send({...action,items:[{direction:"一样"},{direction:"一样 "}]},id)).status).toBe(422);
  expect((await send({...action,items:[...action.items,{}]},id)).status).toBe(422);
  expect((await read(send(action,id))).session?.turns.at(-1)?.batch).toMatchObject({ordinal:1,count:3});
  expect((await read(send(action,id))).session!.turns).toHaveLength(2);
  expect((await send({...action,items:[{direction:"恶意替换"}]},id)).status).toBe(409);
  expect((await send({action:"branch",version:1},id)).status).toBe(409);
  const first = withLibrary(claimJob)!;
  expect(withLibrary(claimJob)).toBeNull();
  expect(() => withLibrary(/** 已有额度也无法自动购买新的素材。 */ db => quoteJob(db,first,{
    kind:"voice",description:"问候",currency:"CNY",costFen:1,spec:{},
  },500))).toThrow("批量");
  withLibrary(/** 完成后立即释放下一候选。 */ db => finishJob(db,first,"横版",{...output,width:320,height:180}));
  const second = withLibrary(claimJob)!;
  expect(withLibrary(/** 当前稿的修改历史不含同组候选。 */ db => jobHistory(db,second))).toHaveLength(1);
  expect(withLibrary(/** 只从母稿生成。 */ db => revisionContext(db,second))).toMatchObject({base:{version:1},previous:[]});
  withLibrary(/** 模拟一项失败。 */ db => failJob(db,second,"未交付"));
  withLibrary(/** 迟到的失败回执不能再次排队。 */ db => failJob(db,second,"重复失败"));
  const last = withLibrary(claimJob)!;
  withLibrary(/** 最后一版交付不会推进母稿。 */ db => finishJob(db,last,"活泼",output));
  const session = (await read(send(action,id))).session!;
  expect(session).toMatchObject({baseVersion:1,adoptedVersion:1});
  expect(session.turns.map(/** 确保没有重复任务。 */ t => t.status)).toEqual(["completed","completed","failed","completed"]);
  expect(session.versions.map(/** 同母稿而非前一候选。 */ item => item.parentVersion)).toEqual([null,1,1]);
  await read(send({action:"adopt",version:2},id));
  const branched = await read(send({action:"branch",version:3},id));
  expect(branched.session).toMatchObject({baseVersion:3,adoptedVersion:2});
  const next = {...action,requestId:randomUUID(),baseVersion:3};
  await read(send(next,id));
  withLibrary(claimJob);
  withLibrary(recoverInterrupted);
  const active = withLibrary(claimJob)!;
  expect(active.request).not.toBe(next.requestId);
  const stop = await read(send({action:"stop",requestId:next.requestId},id));
  expect(stop.session?.turns.at(-1)?.status).toBe("stopped");
  expect(withLibrary(/** 晚到结果不能提交第三项。 */ db => finishJob(db,active,"晚到",output))).toBe(false);
  expect(withLibrary(claimJob)).toBeNull();
});

it("显式保存的风格只属于同店，跨作品复用时重新选择 Logo，更新和删除检查修订", /** 验证真实快照投影与店照撤权。 */ async () => {
  const store = getShopByCard(card)!;
  const photo = {id:"photo_"+randomUUID(),uploadedAt:new Date().toISOString(),visible:false,cover:false,
    category:"other",itemId:null,caption:"标志",takenOn:"",a2Enabled:true,a2Role:"logo"};
  withShopDb(/** 为当前门店登记商标。 */ db => insertPhotoFile(db,store.merchant.id,photo.id,500,photo.uploadedAt));
  const saved = saveShop("owner",store.merchant.id,{...store,photos:[photo]});
  const id = (await read(send({...prompt(),assetIds:["usr_first",photo.id]}))).session!.id;
  const base = withLibrary(claimJob)!;
  const own = join(root,"c1",base.id);
  mkdirSync(own,{recursive:true});
  writeFileSync(join(own,"snapshot.json"),JSON.stringify({
    style:{font_color:[255,180,40,255],font_size:42,margin_bottom:140,stroke_width:3,stroke_color:[0,0,0,255],
      bg_color:[0,0,0],aspect_ratio:"1:1",include_video_audio:true,private:"不应迁移"},
    tracks:{video:[{assetId:"usr_first",timeline_window:{end:1200}}],subtitles:[{text:"仅限该作品"}],
      sound:{musicId:"不可复制"},effects:[{kind:"fade_out",durationMs:210}],
      decorations:[{assetId:photo.id,widthPercent:18,position:"top_right",timeline_window:{start:900,end:1200}}]},
  }));
  withLibrary(/** 生产已完成的可编辑版本。 */ db => finishJob(db,base,"完成",{...output,logoId:photo.id}));
  const save = {action:"saveBrand",version:1,name:"门店主色"};
  expect((await send({...save,settings:{font_size:99}},id)).status).toBe(422);
  const actual = (await read(send(save,id))).brands![0];
  const ref = {id:actual.id,revision:actual.revision};
  expect(actual).toMatchObject({name:"门店主色",revision:1,typography:{typeface:"Noto",font_size:42},
    logo:{position:"top_right",tailMs:300,widthPercent:18},fadeMs:210});
  expect(JSON.stringify(actual)).not.toMatch(/不应迁移|仅限该作品|不可复制|photo_|usr_first|aspect_ratio/);
  const other = createStore("另一门店");
  expect((await read(send(undefined,undefined,other))).brands).toEqual([]);
  const foreign = (await read(send(prompt(),undefined,other))).session!.id;
  const foreignJob = withLibrary(claimJob)!;
  withLibrary(/** 另一门店也有可编辑母稿。 */ db => finishJob(db,foreignJob,"第二家门店",output));
  const apply = {action:"variants",requestId:randomUUID(),items:[{}],baseVersion:1,brand:ref};
  expect((await send(apply,foreign,other)).status).toBe(409);
  expect((await send({action:"deleteBrand",target:ref},foreign,other)).status).toBe(409);
  expect((await send(save,id,other)).status).toBe(404);
  const second = (await read(send(prompt()))).session!.id;
  const job = withLibrary(claimJob)!;
  withLibrary(/** 第二作品只包含原片。 */ db => finishJob(db,job,"另一稿",output));
  expect((await send({...apply,logoId:"photo_"+randomUUID()},second)).status).toBe(422);
  const result = await read(send({...apply,logoId:photo.id},second));
  expect(result.session?.turns.at(-1)?.assetIds).toEqual([photo.id]);
  const queued = withLibrary(claimJob)!;
  saveShop("owner",store.merchant.id,{...saved,photos:[{...photo,a2Enabled:false}]});
  expect(() => withLibrary(db => withShopDb(shops => jobMaterials(db,queued,shops)))).toThrow("撤回");
  withLibrary(/** 无权继续生成。 */ db => failJob(db,queued,"标志不可用"));
  const renamed = await read(send({action:"renameBrand",target:ref,name:"更新名称"},id));
  expect(renamed.brands![0]).toMatchObject({revision:2,name:"更新名称"});
  expect((await send({action:"deleteBrand",target:ref},id)).status).toBe(409);
  const updated = await read(send({...save,target:{...ref,revision:2}},id));
  expect(updated.brands![0]).toMatchObject({revision:3,name:"门店主色"});
  expect((await read(send({action:"deleteBrand",target:{...ref,revision:3}},id))).brands).toEqual([]);
  expect((await read(send(undefined,id))).session?.versions).toHaveLength(1);
});

it("下一轮继续只读回同店同作品紧邻失败的进度，改选、换版、改授权或替换原件均失效",
  /** 真实提交两次请求，模拟进程退出后的回执清理和重新挂载。 */ async () => {
    const id = (await read(send(prompt()))).session!.id;
    const db = new DatabaseSync(join(root,"library.sqlite"));
    try {
      const first = claimJob(db)!;
      const dir = join(root,first.id), path = join(root,"original.mp4");
      mkdirSync(dir);
      writeFileSync(path,"first");
      /** 每次组装一份全新的内部请求，避免带入旧的挂载路径。 */
      function make(turn:string):Creation {
        return {outputDir:join(root,turn),prompt:"继续",history:[],selectedAssetIds:[],
          assets:[{id:"usr_first",name:"外景",path}]};
      }
      const input = make(first.id);
      await bindProgress(db,root,first,input,1);
      expect(input.checkpointKey).toHaveLength(64);
      const file = join(dir,"checkpoint.json");
      writeFileSync(file,JSON.stringify({checkpointKey:input.checkpointKey,nodes:{load_media:{}}}));
      writeFileSync(join(dir,"request.json"),"private");
      expect(await preserveProgress(input)).toBe(true);
      expect(existsSync(join(dir,"request.json"))).toBe(false);
      finishJob(db,first,"未交付",undefined,{failure:{stage:"plan_timeline_pro",reason:"execution"}});
      await read(send({...prompt(),prompt:"继续",assetIds:[]},id));
      const next = claimJob(db)!;
      /** 只传入本轮已验证的文件与授权信息。 */
      async function resume(overrides:Partial<Creation>={},revision=1) {
        const current = {...make(next.id),...overrides};
        await bindProgress(db,root,next,current,revision);
        return current.resumeCheckpoint;
      }
      expect(await resume()).toBe(file);
      expect(await resume({},2)).toBeUndefined();
      expect(await resume({baseDir:"changed"})).toBeUndefined();
      expect(await resume({assets:[{id:"usr_other",name:"其他",path}]})).toBeUndefined();
      expect(await resume({readOnly:true})).toBeUndefined();
      writeFileSync(path,"modified file");
      expect(await resume()).toBeUndefined();
    } finally { db.close(); }
  });

it("同一创作诉求中，纯文字、剪辑失败和保留部分候选的结果分别入库并影响后续上下文",
  /** 模拟 Python 结果文件，实际执行交付检查、SQLite 写入和下一轮读取。 */ async () => {
    const id = (await read(send({...prompt(),readOnly:true}))).session!.id;
    const first = withLibrary(claimJob)!;
    withLibrary(db => finishJob(db,first,"方向一和方向二"));
    for (const partial of [false,true]) {
      await read(send({...prompt(),prompt:partial ? "继续" : "用第二个方向吧"},id));
      const job = withLibrary(claimJob)!;
      const outputDir = join(root,"c1",job.id);
      const input:Creation = {outputDir,outputLimit:4,prompt:"继续",assets:[],selectedAssetIds:[],history:[]};
      const item = {id:"c-"+randomUUID(),kind:"decoration",width:32,height:32,name:"角标"};
      mkdirSync(join(outputDir,"generated"),{recursive:true});
      if (partial) await sharp({create:{width:32,height:32,channels:4,background:"red"}}).png()
        .toFile(join(outputDir,"generated",item.id+".png"));
      const failure = {stage:"render_video",reason:"sequence"};
      const result = join(outputDir,"result.json");
      writeFileSync(result,JSON.stringify({failure:{...failure,reason:"secret"}}));
      await expect(inspectOutput(input)).rejects.toThrow();
      writeFileSync(result,JSON.stringify({failure,candidates:partial ? [item] : undefined}));
      const {reply,info,extras} = await inspectOutput(input);
      expect(reply).toContain("时间线");
      expect(info).toBeUndefined();
      withLibrary(db => finishJob(db,job,reply,info,extras));
      const state = (await read(send(undefined,id))).session!;
      expect(state.turns[0].status).toBe("completed");
      expect(state.turns.at(-1)).toMatchObject({status:"failed",version:null});
      expect(state.versions).toHaveLength(0);
      if (partial) {
        expect(state.turns.at(-1)?.candidates?.[0].id).toBe(item.id);
        expect(withLibrary(db => jobHistory(db,job)).at(-1)?.context).toMatchObject({status:"failed",failure});
      }
    }
  });

it("撤回店照同步封闭计算与云端多级派生、试听及旧版导出，独立文生和原授权记录保留",
  /** 模拟真实授权、回执、采用与恢复，所有图片和视频仅使用临时文件。 */ async () => {
    const store = getShopByCard(card)!;
    const photo = {id:"photo_"+randomUUID(),uploadedAt:new Date().toISOString(),visible:false,cover:false,
      category:"other",itemId:null,caption:"授权参考图",takenOn:"",a2Enabled:true,a2Role:"logo"};
    withShopDb(/** 登记本店可用参考图。 */ db => insertPhotoFile(db,store.merchant.id,photo.id,400,photo.uploadedAt));
    const saved = saveShop("owner",store.merchant.id,{...store,photos:[photo]});
    const id = (await read(send({...prompt(),assetIds:["usr_first",photo.id]}))).session!.id;
    const first = withLibrary(claimJob)!;
    const local = {id:"c-"+randomUUID(),name:"计算插图",kind:"illustration" as const,width:80,height:80};
    const dir = join(root,"c1",first.id,"generated");
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,local.id+".png"),"local");
    withLibrary(/** 计算候选绑定所有可见原件。 */ db => finishJob(db,first,"插图",undefined,{candidates:[local]}));

    /** 已审批的异步回执只保存媒体和实际输入标识，不依赖模型或网络。 */
    async function generate(kind:"illustration"|"transition", spec:Record<string,string>, failed=false) {
      await read(send({...prompt(),assetIds:[]},id));
      const request = withLibrary(claimJob)!;
      withLibrary(/** 使用真实报价确认路径。 */ db => quoteJob(db,request,{
        kind,description:"取回候选",costFen:20,currency:"CNY",spec:{...spec,previewOnly:true},
      },0));
      const quote = (await read(send(undefined,id))).session!.turns.at(-1)!.quote!;
      await read(send({action:"approve",requestId:request.request,quoteId:quote.id},id));
      const job = withLibrary(claimJob)!;
      const ticket = withLibrary(/** 一次性领取。 */ db => consumeAuthorization(db,job))!;
      const item = {...local,id:ticket.assetId,name:"云端候选",kind};
      const folder = join(root,"c1","receipts",id,ticket.assetId.slice(2));
      mkdirSync(join(folder,"generated"),{recursive:true});
      writeFileSync(join(folder,"generated",item.id+(kind==="transition"?".mp4":".png")),"cloud");
      writeFileSync(join(folder,"result.json"),JSON.stringify({generated:[item]}));
      const db = new DatabaseSync(join(root,"library.sqlite"));
      try {
        db.prepare("INSERT INTO c1_generations(charge) VALUES(?)").run(ticket.assetId.slice(2));
        await collectReceipt(db,join(root,"c1"),id,ticket.assetId);
        if (failed) failJob(db,job,"未完成");
        else finishJob(db,job,"候选");
      } finally { db.close(); }
      return item;
    }
    const direct = await generate("illustration",{source:photo.id});
    const clean = await generate("illustration",{});
    const mixed = await generate("transition",{before:clean.id,after:direct.id});
    const fromComputed = await generate("illustration",{source:local.id});
    const recovery = await generate("transition",{before:mixed.id,after:clean.id},true);
    const standalone = await generate("illustration",{},true);
    await read(send({...prompt(),candidateId:mixed.id},id));
    const edit = withLibrary(claimJob)!;
    mkdirSync(join(root,"c1",edit.id));
    writeFileSync(join(root,"c1",edit.id,"video.mp4"),"video");
    withLibrary(/** 只有实际使用的云端素材纳入本版。 */ db => finishJob(db,edit,"成片",{...output,generated:[mixed]}));
    await read(send({...prompt(),assetIds:[],baseVersion:1,previewVersion:1,soundPreview:true,
      sound:{denoise:true,normalize:false,duck:false,volume:0}},id));
    const mix = withLibrary(claimJob)!;
    mkdirSync(join(root,"c1",mix.id));
    writeFileSync(join(root,"c1",mix.id,"video.mp4"),"mix");
    withLibrary(/** 试听不创建新版本。 */ db => finishJob(db,mix,"试听",{...output,sound:{denoise:true,normalize:false,duck:false,volume:0}}));
    const before = (await read(send(undefined,id))).session!;
    const candidates = before.turns.flatMap(/** 所有成功交付的独立候选。 */ turn => turn.candidates ?? []);
    const keep = candidates.find(/** 与同轮已选原片无关。 */ item => item.id === clean.id)!;
    const blocked = candidates.filter(/** 三条引用关系分别覆盖单张改画与两段过渡。 */ item => item.id !== clean.id);
    expect(blocked.map(/** 对照真实生成标识。 */ item => item.id)).toEqual([local.id,direct.id,mixed.id,fromComputed.id]);
    const v = before.versions[0];
    const links = [...blocked.map(/** 复用撤权前已取得的地址。 */ item => item.url),before.mix!.url,
      before.turns.find(/** 独立失败回执。 */ t => t.recovery)!.recovery!.asset!.url,
      v.url,v.downloadUrl,v.url+"&format=srt",v.generated![0].url];
    /** 通过媒体路由验证已有地址，避免只验证前端投影。 */
    async function getStatus(url:string): Promise<number> {
      const response = await media(new Request(origin+url,{headers:{cookie}}));
      await response.arrayBuffer();
      return response.status;
    }
    for (const url of links) expect(await getStatus(url)).toBe(200);
    const revoked = saveShop("owner",store.merchant.id,{...saved,photos:[{...photo,a2Enabled:false}]});
    for (const url of links) expect(await getStatus(url)).toBe(404);
    expect(await getStatus(keep.url)).toBe(200);
    const after = (await read(send(undefined,id))).session!;
    expect(after.versions).toEqual([]);
    expect(after.mix).toBeUndefined();
    expect(after.turns.flatMap(/** 只有纯文生素材仍可查看。 */ turn => turn.candidates ?? [])).toEqual([keep]);
    expect(after.turns.flatMap(/** 仅独立文生仍可取回。 */ turn => turn.recovery?.id ?? [])).toEqual([standalone.id]);
    expect((await send({action:"adopt",version:1},id)).status).toBe(404);
    expect((await send({...prompt(),assetIds:[],baseVersion:1,resumeAssetId:recovery.id},id)).status).toBe(404);
    expect((await send({...prompt(),assetIds:[],baseVersion:1,candidateId:mixed.id},id)).status).toBe(404);
    await read(send({...prompt(),assetIds:[],baseVersion:1,previewVersion:1,resumeAssetId:standalone.id},id));
    const restored = withLibrary(claimJob)!;
    expect(withLibrary(/** 复用独立素材时也不能再次收费。 */ db => consumeAuthorization(db,restored))).toBeUndefined();
    saveShop("owner",store.merchant.id,{...revoked,photos:[photo]});
    expect(await getStatus(v.url)).toBe(200);
  });
