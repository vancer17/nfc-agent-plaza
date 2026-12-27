/** 验证资料归属、可恢复的任务转换及真实 MP4 的原子登记；约定接口不调用付费供应商。 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { createShop,saveShop,getShopByCard } from "@/server/shops/store";
import * as shopPhotos from "@/server/shops/a2-photos";
import { insertAsset,listLibrary,mediaPath,withLibrary } from "./library";
import { approveGeneration,createGeneration,getGeneration,claimGeneration,releaseGeneration,completeGeneration,generationGallery,generationRefs,withGenerationLibrary } from "./generation-store";
import { advanceGeneration } from "./generation-worker";
import { LianjingClient,LianjingError,LianjingRejection } from "./lianjing";

let dir: string, cardId: string;
const owner = "guest";
const input = (mode: "auto"|"review") => ({ cardId, mode, intent:"不要旁白", requestId:randomUUID(), customerAssetIds:["usr_photo"], merchantPhotoIds:[] });
const prompt = "图1中的碗保持一致。第一镜蒸汽缓慢升起。第二镜筷子挑起面条。";
const project = (status:string,scriptStatus:string,output=false) => ({
  id:"aa", rounds:[{status, scripts:[{id:"bb",title:"一碗热面",status:scriptStatus,takes:output?[{status:"succeeded",outputs:[{media_type:"video",asset_id:74}]}]:[]}]}],
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),"a2-director-test-"));
  vi.stubEnv("PLAZA_CONFIG_FILE","");
  vi.stubEnv("A2_LIANJING_ENV_FILE",join(dir,"unused.env"));
  vi.stubEnv("A2_DATA_DIR", join(dir,"library"));
  vi.stubEnv("SHOP_DATA_DIR", join(dir,"shops"));
  vi.stubEnv("A2_LIANJING_BASE_URL","http://127.0.0.1:1/api/v1");
  vi.stubEnv("A2_LIANJING_USERNAME","workflow-test");
  vi.stubEnv("A2_LIANJING_PASSWORD","test-secret");
  vi.spyOn(LianjingClient.prototype,"capabilities").mockResolvedValue({visitText:true,idempotency:true});
  const shop = createShop("merchant",{name:"面馆",category:"restaurant"});
  cardId = saveShop("merchant",shop.merchant.id,{...shop,status:"active", enabledApps:["a2"]}).cards[0].cardId;
  insertAsset(owner,{id:"usr_photo",kind:"image",name:"我的面",frames:null,width:320,height:320,bytes:128});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir,{recursive:true,force:true}); });

describe("真实生成链路", () => {
  it("零图接受方向、想法或显式自主创作，空请求和无效照片仍被拒绝", () => {
    const empty = { ...input("auto"), intent:"   ", customerAssetIds:[] };
    for (const intent of ["创作风格：美食特写", "突出蒸汽", "创作风格：生活随拍\n拍窗边的面"]) {
      const data = {...empty, requestId:randomUUID(), intent};
      const job = createGeneration(owner, data);
      expect(getGeneration(owner,job.id)).toMatchObject({intent,referenceCount:0});
      expect(createGeneration(owner,data).id).toBe(job.id);
    }
    expect(() => createGeneration(owner,empty)).toThrow(/AI 自由发挥/);
    expect(() => createGeneration(owner,{...empty,autoCreative:false,overlay:{shopName:true}})).toThrow(/AI 自由发挥/);
    expect(() => createGeneration(owner,{...empty,autoCreative:true,customerRoles:{other:"subject"}})).toThrow(/本次选中/);
    expect(() => createGeneration(owner,{...input("auto"),merchantPhotoIds:["x","y","z","w"]})).toThrow(/最多/);
    expect(() => createGeneration(owner,{...input("auto"),merchantPhotoIds:["usr_photo"]})).toThrow(/不重复/);
    expect(createGeneration(owner,{...empty,autoCreative:true})).toMatchObject({intent:"",autoCreative:true,referenceCount:0});
    expect(createGeneration(owner,{...input("review"),intent:""}).referenceCount).toBe(1);
  });

  it("无图建单丢失响应后按任务 ID 重发原请求，两个会话不因空素材串单", async () => {
    const shop = getShopByCard(cardId)!;
    const updated = saveShop("merchant",shop.merchant.id,{...shop,
      merchant:{...shop.merchant,description:"手工制面",address:"不需要传输的地址"},
      items:[{id:"special",merchantId:shop.merchant.id,name:"牛肉面",description:"内部描述",type:"dish"}]});
    const prototype = LianjingClient.prototype;
    const upload = vi.spyOn(prototype,"upload");
    const find = vi.spyOn(prototype,"findProjectForUploads");
    const create = vi.spyOn(prototype,"create")
      .mockRejectedValueOnce(new LianjingError("超时",true))
      .mockResolvedValueOnce("second")
      .mockResolvedValueOnce("first");
    const data = {...input("review"),customerAssetIds:[],intent:"",autoCreative:true};
    const first = createGeneration(owner,data);
    await advanceGeneration();
    const second = createGeneration("another",data);
    await advanceGeneration();
    saveShop("merchant",shop.merchant.id,{...updated,merchant:{...updated.merchant,name:"新名字"}});
    vi.stubEnv("A2_LIANJING_TEXT_MODEL","different");
    withLibrary(db=>db.prepare("UPDATE a2_generations SET due=0 WHERE id=?").run(first.id));
    await advanceGeneration();
    const calls = create.mock.calls.map(([body]) => body);
    expect(calls[0]).toMatchObject({idempotency_key:first.id,product_asset_ids:[],
      settings:{reference_roles:[],description:expect.stringContaining("面馆（餐饮）"),params:{duration:12,aspect_ratio:"9:16"}}});
    expect(calls[0].settings.description).toContain("手工制面");
    expect(calls[0].settings.description).toContain("牛肉面");
    expect(calls[0].settings.description).not.toMatch(/内部描述|不需要传输的地址/);
    expect(calls[1].idempotency_key).toBe(second.id);
    expect(calls[2]).toEqual(calls[0]);
    expect(upload).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    expect(withLibrary(db=>db.prepare("SELECT json_extract(progress,'$.project') AS project FROM a2_generations WHERE id=?").get(first.id)?.project)).toBe("first");
  });

  it("无图不向旧版连镜提交，恢复后仍处理原单", /** 模拟入队后上游被替换，验证保留阶段。 */ async (): Promise<void> => {
    const prototype = LianjingClient.prototype;
    vi.mocked(prototype.capabilities).mockResolvedValue({visitText:false,idempotency:false});
    const create = vi.spyOn(prototype,"create").mockResolvedValue("first-project");
    const job = createGeneration(owner,{...input("auto"),customerAssetIds:[]});
    await advanceGeneration();
    expect(getGeneration(owner,job.id)).toMatchObject({status:"queued",error:expect.stringContaining("保留进度")});
    expect(create).not.toHaveBeenCalled();
    const client = new LianjingClient({base:"",username:"",password:"",video:"",vision:""});
    expect(await client.findProjectForUploads([],job.createdAt)).toBeNull();
    vi.mocked(prototype.capabilities).mockResolvedValue({visitText:true,idempotency:true});
    makeDue(job.id);
    await advanceGeneration();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({idempotency_key:job.id}));
    expect(getGeneration(owner,job.id)).toMatchObject({status:"planning",error:null});
  });

  it.each([
    { intent:"创作风格：美食特写", photo:false, step:"create", detail:"AI 生成服务连接异常，请稍后重试", expected:"AI 生成服务连接异常，请稍后重试" },
    { intent:"沿着碗边推进", photo:false, step:"create", detail:"文本模型暂时不可用，请稍后重试", expected:"AI 生成服务繁忙，请稍后重试" },
    { intent:"沿着碗边推进", photo:false, step:"create", detail:"unknown error at /srv/private", expected:"分镜规划失败，请调整拍摄想法后重试" },
    { intent:"", photo:true, step:"facts", detail:"目标地址不允许访问：internal.host 解析到 fd00::1", expected:"AI 生成服务连接异常，请稍后重试" },
    { intent:"", photo:true, step:"facts", detail:"解析失败 /srv/secret.png", expected:"参考素材分析失败，请更换素材后重试" },
  ])("规划失败按实际环节提供安全提示，保留原始创意（$step $detail）", async ({intent,photo,step,detail,expected}) => {
    const prototype = LianjingClient.prototype;
    vi.spyOn(prototype,"upload").mockResolvedValue(91);
    const create = vi.spyOn(prototype,"create").mockResolvedValue("aa");
    vi.spyOn(prototype,"project").mockResolvedValue({id:"aa",rounds:[{
      status:"failed", error:"internal error at 10.0.0.1",
      steps:[{step:"other",status:"skipped",error:"跳过"},{step,status:"failed",error:detail}],
    }]});
    const render = vi.spyOn(prototype,"render").mockResolvedValue();
    const job = createGeneration(owner,{...input("auto"),intent,customerAssetIds:photo?["usr_photo"]:[]});
    for (let i=0;i<(photo?3:2);i++) await advanceGeneration();
    if (intent) expect(create.mock.calls[0][0].settings.description).toContain(intent);
    expect(getGeneration(owner,job.id)).toMatchObject({status:"failed",error:expected,intent});
    expect(render).not.toHaveBeenCalled();
    expect(await advanceGeneration()).toBe(false);
  });

  it.each([
    ["Input data may contain inappropriate content. request_id=test", "内容未通过审核，请调整拍摄想法或参考素材后重试"],
    ["Access denied, overdue payment", "AI 生成服务额度不足，请联系商家"],
    ["Throttling.RateQuota: Requests rate limit exceeded", "AI 生成服务繁忙，请稍后重试"],
    ["internal 10.0.0.1 key=test /srv/provider.json", "视频生成失败，请稍后重试"],
  ])("视频生成失败不转发供应商原文，也不重复渲染（%s）", async (detail,expected) => {
    const prototype = LianjingClient.prototype;
    vi.spyOn(prototype,"create").mockResolvedValue("aa");
    vi.spyOn(prototype,"project").mockResolvedValueOnce(project("ready","draft")).mockResolvedValueOnce({
      id:"aa", rounds:[{status:"ready",scripts:[{
        id:"bb",title:"面馆",status:"failed",error:"raw provider message",
        takes:[{status:"failed",error_message:detail}],
      }]}],
    });
    vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt});
    const render = vi.spyOn(prototype,"render").mockResolvedValue();
    const job = createGeneration(owner,{...input("auto"),customerAssetIds:[]});
    for(let i=0;i<3;i++) await advanceGeneration();
    withLibrary(db=>db.prepare("UPDATE a2_generations SET due=0 WHERE id=?").run(job.id));
    await advanceGeneration();
    expect(getGeneration(owner,job.id)).toMatchObject({status:"failed",error:expected});
    expect(await advanceGeneration()).toBe(false);
    expect(render).toHaveBeenCalledExactlyOnceWith("bb",job.id);
  });

  it("无图直接出片不等待分镜确认，渲染使用任务的唯一编号", async () => {
    const prototype = LianjingClient.prototype;
    vi.spyOn(prototype,"create").mockResolvedValue("aa");
    vi.spyOn(prototype,"project").mockResolvedValue(project("ready","draft"));
    vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt:"沿着碗边推进"});
    const render = vi.spyOn(prototype,"render").mockResolvedValue();
    const job = createGeneration(owner,{...input("auto"),customerAssetIds:[]});
    for(let i=0;i<3;i++) await advanceGeneration();
    expect(render).toHaveBeenCalledExactlyOnceWith("bb",job.id);
    expect(getGeneration(owner,job.id)).toMatchObject({status:"rendering",plan:"沿着碗边推进"});
  });

  it("门店商品、室内与门头在相册和实际生成时使用相同用途", () => {
    const categories = ["item", "interior", "exterior"] as const;
    const photos = categories.map(category => ({ id: "photo_" + randomUUID(), itemId: null, category, caption: "",
      takenOn: "", uploadedAt: new Date().toISOString(), visible: false, cover: false, a2Enabled: true, a2Role: "reference" as const }));
    vi.spyOn(shopPhotos, "getA2ShopPhotos").mockReturnValue(photos);
    vi.spyOn(shopPhotos, "getA2ShopPhotoPath").mockImplementation((_card, photoId) => join(dir, photoId));
    const gallery = generationGallery(cardId).merchantPhotos;
    const selected = generationRefs(owner, {...input("review"), customerAssetIds: [], merchantPhotoIds: photos.map(p => p.id)});
    expect(gallery.map(p => p.role)).toEqual(["subject", "environment", "storefront"]);
    expect(selected.map(p => p.role)).toEqual(gallery.map(p => p.role));
    expect(gallery.at(-1)?.name).toBe("门店门头");
  });

  it("相同提交只建一个任务，其他设备的素材、任务以及外店照片不可读取",() => {
    const data = input("auto");
    const job = createGeneration(owner,data);
    expect(createGeneration(owner,data).id).toBe(job.id);
    expect(() => createGeneration(owner,{...data,intent:"不同意图"})).toThrow(/提交编号/);
    expect(() => getGeneration("other",job.id)).toThrow(/找不到/);
    expect(() => createGeneration("other",{...data,requestId:randomUUID()})).toThrow(/找不到/);
    expect(() => createGeneration(owner,{...data,requestId:randomUUID(),merchantPhotoIds:["otherShop"]})).toThrow(/不属于/);
    const claimed = claimGeneration()!;
    expect(claimGeneration()).toBeNull();
    releaseGeneration(claimed,"planning",{uploads:[]});
    expect(claimGeneration()?.id).toBe(job.id);
  });

  it.each([true,false])("先看分镜再编辑，原生模型只提交一次，支持下载 MP4 与继续剪辑（有图 %s）",async(withPhoto) => {
    const prototype = LianjingClient.prototype;
    vi.spyOn(prototype,"upload").mockResolvedValue(91);
    const create = vi.spyOn(prototype,"create").mockResolvedValue("aa");
    vi.spyOn(prototype,"project").mockResolvedValueOnce(project("ready","draft")).mockResolvedValueOnce(project("ready","done",true));
    const draft = withPhoto ? prompt : "第一镜蒸汽缓慢升起。第二镜筷子挑起面条。";
    vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt:draft});
    const edit = vi.spyOn(prototype,"edit").mockResolvedValue();
    const render = vi.spyOn(prototype,"render").mockResolvedValue();
    const path = join(dir,"fixture.mp4");
    execFileSync("ffmpeg",["-loglevel","error","-f","lavfi","-i","testsrc2=size=160x240:rate=30:duration=1","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",path]);
    vi.spyOn(prototype,"download")
      .mockRejectedValueOnce(new LianjingError("暂时无法交付成片"))
      .mockResolvedValueOnce(new Response(readFileSync(path), {headers:{"Content-Type":"video/mp4"}}));
    const job = createGeneration(owner,{...input("review"),customerAssetIds:withPhoto?["usr_photo"]:[]});
    for (let i=0;i<(withPhoto?3:2);i++) await advanceGeneration();
    expect(create.mock.calls[0][0]).toMatchObject({idempotency_key:job.id,product_asset_ids:withPhoto?[91]:[]});
    expect(getGeneration(owner,job.id)).toMatchObject({status:"review",plan:draft});
    expect(render).not.toHaveBeenCalled();
    const revised = "第一镜沿着碗边推进，第二镜让汤滴落回碗中。";
    approveGeneration(owner,job.id,{plan:revised});
    approveGeneration(owner,job.id,{plan:revised});
    await advanceGeneration();
    expect(edit).toHaveBeenCalledWith("bb","generic",revised);
    expect(render).toHaveBeenCalledExactlyOnceWith("bb",job.id);
    withLibrary(db=>db.prepare("UPDATE a2_generations SET due=0 WHERE id=?").run(job.id));
    await advanceGeneration();
    await advanceGeneration();
    expect(getGeneration(owner,job.id)).toMatchObject({status:"failed",canRecoverOutput:true});
    approveGeneration(owner,job.id,{retryOutput:true});
    await advanceGeneration();
    expect(render).toHaveBeenCalledTimes(1);
    const result = getGeneration(owner,job.id);
    expect(result).toMatchObject({status:"succeeded",workId:job.id,asset:{kind:"video",durationFrames:30}});
    expect(readFileSync(mediaPath(result.asset!.id,"video"))).toEqual(readFileSync(path));
    expect(listLibrary(owner,cardId).works[0].shots[0].assetId).toBe(result.asset!.id);
    expect(listLibrary("other",cardId).assets).toHaveLength(0);
  });

  it("顾客能指定自有环境图用途，撤回或关停后审批不能触发付费视频",async() => {
    const prototype = LianjingClient.prototype;
    const upload = vi.spyOn(prototype,"upload").mockResolvedValue(91);
    vi.spyOn(prototype,"create").mockResolvedValue("aa");
    vi.spyOn(prototype,"project").mockResolvedValue(project("ready","draft"));
    vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt});
    const render = vi.spyOn(prototype,"render").mockResolvedValue();
    expect(() => createGeneration(owner,{...input("review"),customerRoles:{other:"environment"}})).toThrow(/本次选中/);
    const job = createGeneration(owner,{...input("review"),customerRoles:{usr_photo:"environment"}});
    for (let i=0; i<3; i++) await advanceGeneration();
    expect(upload.mock.calls[0][0].role).toBe("environment");
    const shop = getShopByCard(cardId)!;
    saveShop("merchant",shop.merchant.id,{...shop,enabledApps:[]});
    approveGeneration(owner,job.id,{plan:prompt});
    await advanceGeneration();
    expect(getGeneration(owner,job.id).status).toBe("failed");
    expect(render).not.toHaveBeenCalled();
  });

  it("过期租约无法覆盖新进程登记的成片",() => {
    const job = createGeneration(owner,input("auto")), stale = claimGeneration()!;
    const output = mediaPath("gen_" + job.id,"video"), incoming = join(dir,"incoming.mp4");
    writeFileSync(output,"good-generation"); writeFileSync(incoming,"stale-generation");
    withLibrary(db=>db.prepare("UPDATE a2_generations SET lease='another-worker' WHERE id=?").run(job.id));
    expect(() => completeGeneration(stale,"过期版本",incoming,{width:2,height:2,frames:1,bytes:16})).toThrow(/租约/);
    expect(readFileSync(output,"utf8")).toBe("good-generation");
  });

  it("旧版连镜已提交的项目按上传图 ID 对账，不再次写剧本", /** 恢复历史进度格式。 */ async (): Promise<void> => {
    const prototype = LianjingClient.prototype;
    vi.mocked(prototype.capabilities).mockResolvedValue({visitText:false,idempotency:false});
    const create = vi.spyOn(prototype,"create");
    const find = vi.spyOn(prototype,"findProjectForUploads").mockResolvedValue("aa");
    vi.spyOn(prototype,"project").mockResolvedValue(project("ready","draft"));
    vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt});
    const job=createGeneration(owner,input("review"));
    const old = claimGeneration()!;
    releaseGeneration(old,"planning",{uploads:[91],creating:true});
    await advanceGeneration(); await advanceGeneration();
    expect(create).not.toHaveBeenCalled();
    expect(find.mock.calls[0][0]).toEqual([91]);
    expect(getGeneration(owner,job.id).status).toBe("review");
  });

  it("无法生成时保留真实失败原因，不会创建图片轮播或占位作品",async() => {
    writeFileSync(mediaPath("usr_photo","image"),"test");
    vi.spyOn(LianjingClient.prototype,"upload").mockRejectedValue(new LianjingError("本次素材未通过模型审核"));
    const job = createGeneration(owner,input("auto"));
    await advanceGeneration();
    expect(getGeneration(owner,job.id)).toMatchObject({status:"failed",asset:null,workId:null,error:"本次素材未通过模型审核"});
    expect(listLibrary(owner,cardId).works).toHaveLength(0);
  });
});

/** 只推进测试库中指定任务的退避时间，保留租约、尝试次数与上游标识。 */
function makeDue(job: string): void {
  withGenerationLibrary(/** 允许当前测试轮次立即领取。 */ db =>
    db.prepare("UPDATE a2_generations SET due=0 WHERE id=?").run(job));
}

it("连镜配置中断后退避并暂停，恢复原任务不生成新单", /** 持久化待恢复阶段。 */ async (): Promise<void> => {
  const prototype = LianjingClient.prototype;
  const create = vi.spyOn(prototype,"create").mockResolvedValue("project");
  const job = createGeneration(owner, {...input("auto"), customerAssetIds:[]});
  vi.stubEnv("A2_LIANJING_ENV_FILE",join(dir,"missing.env"));
  vi.stubEnv("A2_LIANJING_PASSWORD","");
  for (let i = 0; i < 7; i++) {
    makeDue(job.id);
    expect(await advanceGeneration()).toBe(true);
    expect(await advanceGeneration()).toBe(false);
  }
  expect(getGeneration(owner,job.id)).toMatchObject({status:"failed",canResume:true});
  expect(create).not.toHaveBeenCalled();
  vi.stubEnv("A2_LIANJING_PASSWORD","updated");
  expect(approveGeneration(owner,job.id,{resume:true})).toMatchObject({status:"queued",canResume:false});
  await advanceGeneration();
  expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({idempotency_key:job.id}));
});

it("上游明确拒绝渲染后可使用原幂等键重试提交", /** 鉴权拒绝与结果未知需要不同的恢复路径。 */ async (): Promise<void> => {
  const prototype = LianjingClient.prototype;
  vi.spyOn(prototype,"create").mockResolvedValue("project");
  vi.spyOn(prototype,"project").mockResolvedValue(project("ready","draft"));
  vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt});
  const render = vi.spyOn(prototype,"render")
    .mockRejectedValueOnce(new LianjingRejection("鉴权失败",false,true)).mockResolvedValue(undefined);
  const job = createGeneration(owner, {...input("auto"), customerAssetIds:[]});
  for (let i=0; i<3; i++) await advanceGeneration();
  expect(getGeneration(owner,job.id)).toMatchObject({status:"rendering",error:expect.stringContaining("保留进度")});
  makeDue(job.id);
  await advanceGeneration();
  expect(render.mock.calls).toEqual([["bb",job.id],["bb",job.id]]);
  expect(getGeneration(owner,job.id)).toMatchObject({status:"rendering",error:null});
});

it("视频提交结果未知且暂时没有镜次时只对账，找到记录后沿用原项目", /** 确认旧项目而不重发渲染。 */ async (): Promise<void> => {
  const prototype = LianjingClient.prototype;
  vi.spyOn(prototype,"create").mockResolvedValue("project");
  const inspect = vi.spyOn(prototype,"project").mockResolvedValue(project("ready","draft"));
  vi.spyOn(prototype,"prompt").mockResolvedValue({format:"generic",prompt});
  const render = vi.spyOn(prototype,"render").mockRejectedValue(new LianjingError("超时",true));
  const job = createGeneration(owner, {...input("auto"), customerAssetIds:[]});
  for (let i=0; i<3; i++) await advanceGeneration();
  inspect.mockRejectedValueOnce(new LianjingRejection("鉴权失败",false,true));
  makeDue(job.id);
  await advanceGeneration();
  makeDue(job.id);
  await advanceGeneration();
  expect(getGeneration(owner,job.id)).toMatchObject({status:"rendering",error:expect.stringContaining("核对")});
  inspect.mockResolvedValue(project("ready","done",true));
  makeDue(job.id);
  await advanceGeneration();
  await advanceGeneration();
  expect(getGeneration(owner,job.id).status).toBe("finalizing");
  expect(render).toHaveBeenCalledExactlyOnceWith("bb",job.id);
  expect(inspect).toHaveBeenLastCalledWith("project");
});
