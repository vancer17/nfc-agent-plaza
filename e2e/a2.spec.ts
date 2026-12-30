/** 通过真实登记的门店和独立顾客设备验证剪辑、跨次母版复用和应用启停。 */
import { randomUUID } from "node:crypto";
import { expect, test as base, type APIRequestContext, type Page, type Route } from "./fixtures";
import { readFile } from "node:fs/promises";
import type { A2GenerationJob } from "../src/domain/a2/generation";
import type { A2Record, A2Asset } from "../src/domain/a2/model";
import type { ShopConfig } from "../src/domain/shops";
import { reviewReady } from "../test/fixtures/review";

/** 经营者使用独立 API 会话，顾客浏览器只访问公开服务。 */
async function saveStore(manager: APIRequestContext, shop: ShopConfig): Promise<ShopConfig> {
  const response = await manager.put("/api/merchant/shops/" + shop.merchant.id, { data: reviewReady(shop) });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).shop;
}

type RegisterShop = (name: string, samplePack?: ShopConfig["a2SamplePack"]) => Promise<ShopConfig>;
const test = base.extend<{ register: RegisterShop }>({
  register: async ({ request }, provide) => {
    const createdIds: string[] = [];
    try {
      await provide(async (name, samplePack = null) => {
        const response = await request.post("/api/merchant/shops", { data: { name: name + "-" + randomUUID().slice(0, 8), category: "restaurant" } });
        expect(response.status()).toBe(201);
        const { shop }: { shop: ShopConfig } = await response.json();
        createdIds.push(shop.merchant.id);
        return saveStore(request, { ...shop, status: "active", enabledApps: ["a2"], a2SamplePack: samplePack });
      });
    } finally {
      for (const id of createdIds) {
        const { shop } = await (await request.get("/api/merchant/shops/" + id)).json();
        if (shop.status === "active") await saveStore(request, { ...shop, status: "paused" });
      }
    }
  },
});

/** 读取当前顾客在指定点位的资料库。 */
async function readLibrary(page: Page, cardId: string): Promise<{ works: A2Record[]; templates: A2Record[]; assets: A2Asset[] }> {
  const response = await page.request.get("/api/a2/library?cardId=" + cardId);
  expect(response.ok()).toBe(true);
  return response.json();
}

async function c1FromCard(page: Page, card: string, surface: "tap" | "workspace", mode: "new" | "library") {
  await page.getByRole("link", {name:"打开剪辑台"}).click();
  await expect(page).toHaveURL(url => surface === "tap"
    ? url.pathname === "/t/" + card + "/studio" && url.searchParams.get("from") === "a2"
    : url.pathname === "/agents/content-workspace" && url.searchParams.get("from") === "workspace-a2" && url.searchParams.get("card") === card);
  await page.getByRole("button", {name:mode === "new" ? "新建剪辑项目" : "样片与素材"}).click();
}

async function closeTools(page: Page) {
  const close = page.getByRole("button", {name:"关闭工具面板"});
  if (await close.isVisible()) await close.click();
}

async function openTools(page: Page, name: string) {
  await closeTools(page);
  await page.getByRole("group", {name:"剪辑工具"}).getByRole("button", {name,exact:true}).click();
}

test("同一真实门店同步出现在工作台和顾客卡页，样片须由店主选用", async ({ page, request, register }) => {
  const shop = await register("山前面馆", "noodle");
  const card = shop.cards[0].cardId;
  const other = await register("个人创作空间");
  const otherCard = other.cards[0].cardId;
  await page.goto("/");
  await page.getByRole("article").filter({has: page.getByRole("heading",{name:"A2 碰卡出片"})})
    .getByRole("link",{name:"打开应用"}).click();
  await expect(page).toHaveURL("/agents/tap-video");
  await expect(page.getByRole("heading", { name: "碰卡出片", level: 1 })).toBeVisible();
  await page.locator('a[href="/agents/tap-video?card=' + card + '&contentScope=merchant"]').click();
  const scene = page.getByRole("region", { name: "当前点位" });
  await expect(scene.getByText(shop.merchant.name, {exact:false}).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "查看插画样片" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "打开剪辑台" })).toHaveAttribute("href", /contentScope=merchant/);
  // 旧无范围链接继续操作匿名项目库，不能把该浏览器里的历史作品转入经营账号。
  await page.goto("/agents/tap-video?card=" + card);
  await c1FromCard(page, card, "workspace", "library");
  await page.getByRole("button", { name: "查看插画样片" }).click();
  await expect(page.getByRole("button",{name:/预览：/})).toHaveCount(3);
  await page.getByRole("button",{name:"小红书",exact:true}).click();
  await page.getByRole("button",{name:"预览：面馆午餐手记"}).click();
  const movie = page.locator('video[aria-label="门店样片"]');
  await expect(movie).toHaveAttribute("src","/a2/bowl-arrives.mp4");
  await expect.poll(() => movie.evaluate((v: HTMLVideoElement) => v.duration)).toBeCloseTo(9, 1);
  await page.getByRole("button",{name:"基于这条草稿剪辑"}).click();
  await expect(page.getByRole("textbox",{name:"镜头文字"})).toHaveValue("午餐的第一碗面");
  await page.getByRole("button", { name: "保存作品", exact: true }).click();
  await expect(page.getByText(/作品已保存/)).toBeVisible();
  const work = (await readLibrary(page, card)).works[0];
  expect(work.cardId).toBe(card);
  const withoutPack = await saveStore(request, { ...shop, a2SamplePack: null });
  await page.goto("/agents/tap-video?card=" + card);
  await c1FromCard(page, card, "workspace", "library");
  await expect(page.getByRole("button", { name: "查看插画样片" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "手动剪辑" })).toBeVisible();
  await page.getByRole("button", { name: "继续剪辑" }).click();
  await expect(page.getByText(/素材已停止提供/)).toBeVisible();
  const existing = (await readLibrary(page, card)).works.find(item => item.id === work.id);
  expect(existing?.shots).toEqual(work.shots);
  await saveStore(request, { ...withoutPack, enabledApps: ["a1"] });
  await page.goto("/agents/tap-video");
  await expect(page.getByRole("heading", { name: shop.merchant.name })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: other.merchant.name })).toBeVisible();
  expect((await page.request.get("/api/a2/library?cardId=" + card)).status()).toBe(404);
  expect((await page.request.post("/api/a2/library", { data: {
    id: work.id, version: work.version, kind: work.kind, name: work.name, platform: work.platform, shots: work.shots, cardId: card,
  } })).status()).toBe(404);
  await page.goto("/t/" + card + "/video");
  await expect(page.getByRole("heading", { name: "这项服务暂未开放", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "打开剪辑台", exact: true })).toHaveCount(0);
  await page.goto("/t/" + otherCard);
  await page.getByRole("link",{name:"AI 帮我出片",exact:true}).click();
  await expect(page.getByRole("button",{name:/预览：/})).toHaveCount(0);
  await expect(page.getByRole("link",{name:"打开剪辑台"})).toBeVisible();
  expect((await page.goto("/t/N8D2A1/video"))?.status()).toBe(404);
});

test("从点位进入 C1 新建项目，未保存的作品可以取消离开或确认返回", async ({page, register}) => {
  const shop = await register("未保存草稿店");
  const card = shop.cards[0].cardId;
  await page.goto("/agents/tap-video?card=" + card);
  await c1FromCard(page, card, "workspace", "new");
  await expect(page).toHaveURL(url => url.pathname === "/agents/content-workspace/new" && url.searchParams.get("card") === card);
  const route = page.url();
  const title = page.getByRole("textbox", {name:"作品名称"});
  await title.fill("未保存的包厢短片");
  const warning = page.waitForEvent("dialog").then(async dialog => {await dialog.dismiss(); return dialog.message();});
  await page.getByRole("link", {name:"返回项目库"}).click();
  expect(await warning).toContain("尚未保存");
  await expect(page).toHaveURL(route);
  await expect(title).toHaveValue("未保存的包厢短片");
  const discard = page.waitForEvent("dialog").then(dialog => dialog.accept());
  await page.getByRole("link", {name:"返回项目库"}).click();
  await discard;
  await expect(page).toHaveURL(url => url.pathname === "/agents/content-workspace" && url.searchParams.get("card") === card && url.searchParams.get("from") === "workspace-a2");
});

test("上传真实视频、选取源区间、保存私有作品；母版可用两批素材独立复用", async ({ page, browser, register, baseURL }) => {
  test.setTimeout(90_000);
  page.on("dialog", (dialog) => dialog.accept());
  const shop = await register("移动剪辑店");
  const cardId = shop.cards[0].cardId;
  const point = "/t/" + cardId + "/video";
  await page.goto(point);
  await c1FromCard(page, cardId, "tap", "library");
  await page.getByRole("button",{name:"手动剪辑"}).click();
  await page.getByRole("button", {name:"分镜与母版编排"}).click();
  const button = (name: string) => page.getByRole("button",{name,exact:true});
  const name = page.getByRole("textbox",{name:"作品名称"});
  const file = page.getByLabel("选择上传文件");
  const names = ["我的午饭.mp4","第一餐.webp","第二餐.webp"];
  const fixtures = ["bowl-arrives.mp4","scallion.webp","window.webp"];
  await file.setInputFiles(await Promise.all(fixtures.map(async (fixture,i) => ({
    name:names[i], mimeType:i===0?"video/mp4":"image/webp", buffer:await readFile("public/a2/"+fixture),
  }))));
  await expect(button(names[2])).toBeVisible({timeout:30_000});
  for (const assetName of [names[0],names[1]]) {
    await button(assetName).click(); await button("添加镜头").click();
  }
  await button("选择分镜 1").click();
  await page.getByLabel("素材入点（秒）").fill("2");
  await page.getByLabel("素材入点（秒）").press("Enter");
  await page.getByRole("textbox",{name:"镜头文字"}).fill("只保留中间三秒");
  await name.fill("午饭初剪");
  await button("分割").click();
  await expect(page.getByRole("group",{name:"分镜列表"}).getByRole("button")).toHaveCount(3);
  await button("撤销").click();
  await button("后移镜头").click();
  await button("前移镜头").click();
  await button("连续播放分镜").click();
  await expect(page.getByRole("region",{name:"作品预览"}).getByRole("img",{name:names[1]})).toBeVisible({timeout:10_000});
  await button("保存作品").click();
  await expect(page.getByText(/作品已保存/)).toBeVisible();
  await button("另存为我的母版").click();
  await page.getByRole("textbox",{name:"保存的母版名称"}).fill("午餐剪法");
  await button("确认保存母版").click();
  await expect(page.getByText(/母版已保存/)).toBeVisible();
  await page.reload();
  const first = await readLibrary(page, cardId);
  expect(first.works[0].shots[0]).toMatchObject({startFrame:60, durationFrames:90, text:"只保留中间三秒"});
  expect(first.templates[0].shots.map((s)=>s.assetId)).toEqual([null,null]);
  for(const [index,pair] of [[names[1],names[2]],[names[2],names[0]]].entries()) {
    await button("我的母版").click();
    await button("套用母版").click();
    for(const [i,assetName] of pair.entries()) {
      await button("选择分镜 "+(i+1)).click(); await button(assetName).click(); await button("替换当前镜头").click();
    }
    await name.fill("午饭作品 "+(index+1));
    await button("保存作品").click();
    await expect(page.getByText(/作品已保存/)).toBeVisible();
    await button("返回我的剪辑").click();
  }
  const after = await readLibrary(page, cardId);
  expect(after.works).toHaveLength(3);
  expect(new Set(after.works.map((work)=>work.shots[0].assetId)).size).toBe(3);
  expect(after.templates).toEqual(first.templates);
  const other = await browser.newContext({baseURL});
  try {
    const guest = await other.newPage();
    await guest.goto(point);
    const stranger = await readLibrary(guest, cardId);
    expect(stranger).toEqual({assets:[],works:[],templates:[]});
    expect((await guest.request.get(after.assets[0].url)).status()).toBe(404);
    expect((await guest.request.delete("/api/a2/library/"+after.works[0].id)).status()).toBe(404);
  } finally { await other.close(); }
});

test("无图出片可直接交给 AI，也可只选方向或只写想法，失败调整保留想法", async ({page, register}) => {
  const shop = await register("无图创作店");
  const cardId = shop.cards[0].cardId;
  const photo = {id:"window", name:"门店窗边", url:"/a2/window.webp", role:"environment"};
  const jobs: A2GenerationJob[] = [];
  const requests: Array<Record<string, unknown>> = [];
  const uploads: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/a2/assets") uploads.push(request.url());
  });
  await page.route("**/api/a2/generations**", route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({json:{jobs, merchantPhotos:[photo], logos:[]}});
    const input = request.postDataJSON();
    requests.push(input);
    const date = new Date().toISOString();
    const job: A2GenerationJob = {
      id:randomUUID(), cardId, intent:input.intent, autoCreative:input.autoCreative, mode:input.mode,
      referenceCount:0, createdAt:date, updatedAt:date, error:null, workId:null,
      status:input.autoCreative ? "succeeded" : input.mode === "review" ? "review" : "failed",
      asset:input.autoCreative ? {id:"film",kind:"video",name:"生成短片.mp4",url:"/a2/bowl-arrives.mp4",durationFrames:270,width:540,height:960} : null,
      plan:input.mode === "review" ? "从窗边向店内推近。" : null,
    };
    jobs.unshift(job);
    return route.fulfill({json:{job}});
  });
  const button = (name:string) => page.getByRole("button",{name,exact:true});
  await page.goto("/t/" + cardId + "/video");
  await expect(button("直接生成短片")).toBeEnabled();
  await expect(button("先看分镜")).toBeEnabled();
  expect(requests).toHaveLength(0);
  await button("直接生成短片").click();
  await expect(page.getByRole("link",{name:"下载 MP4"})).toBeVisible();
  expect(requests[0]).toMatchObject({intent:"",mode:"auto",autoCreative:true});
  await page.reload();
  await button("我的成片").click();
  const history = page.getByRole("region",{name:"生成记录"});
  await expect(history.getByText("AI 自由发挥")).toBeVisible();
  await expect(history.getByText(/无参考图/)).toBeVisible();
  await button("查看成片").click();
  await button("创作另一条").click();

  await button("门店推广").click();
  await button("先看分镜").click();
  await expect(page.getByLabel("分镜与拍摄提示")).toHaveValue("从窗边向店内推近。");
  expect(requests[1]).toMatchObject({intent:"创作风格：门店推广",mode:"review"});
  expect(requests[1]).not.toHaveProperty("autoCreative");
  await button("创作另一条").click();

  const brief = "从午后的光影切到傍晚";
  await page.getByLabel("拍摄想法").fill("  " + brief + "  ");
  await button("选择或上传照片").click();
  await button("门店提供").click();
  await button("门店窗边 · 门店环境").click();
  await button("完成选择").click();
  await button("清空照片").click();
  await button("直接生成短片").click();
  await button("调整后再拍").click();
  await expect(page.getByLabel("拍摄想法")).toHaveValue(brief);
  expect(requests[2]).toMatchObject({intent:brief,mode:"auto"});
  expect(requests[2]).not.toHaveProperty("autoCreative");
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request).toMatchObject({cardId,customerAssetIds:[],merchantPhotoIds:[]});
    expect(request).not.toHaveProperty("customerRoles");
  }
  expect(uploads).toHaveLength(0);
});

/** 同一流程覆盖实体卡与独立门店地址；仅替代长耗时生成服务，母版和上传真实保存。 */
for (const entryKind of ["physical", "online"] as const) {
test((entryKind === "online" ? "独立门店链接：" : "") + "AI 出片默认入口可复用创作母版，刷新后修改分镜并下载结果", async ({page, register}) => {
  const shop = await register("镜头验证店");
  let card = shop.cards[0].cardId;
  const jobId = randomUUID();
  let job: A2GenerationJob | undefined;
  const received: Array<Record<string, unknown>> = [];
  const photo = {id:"store-window", name:"商家入口实拍", url:"/a2/window.webp", role:"storefront"};
  const logo = {id:"store-logo", name:"门店品牌", url:"/a2/scallion.webp"};
  await page.route("**/api/a2/generations**", async route => {
    const request = route.request();
    const detail = new URL(request.url()).pathname.endsWith("/" + jobId);
    if (!detail && request.method() === "GET") {
      return route.fulfill({json:{jobs:job ? [job] : [],merchantPhotos:[photo],logos:[logo]}});
    }
    if (!detail) {
      const payload = request.postDataJSON();
      received.push(payload);
      const date = new Date().toISOString();
      job = {id:jobId,cardId:card,intent:payload.intent,mode:payload.mode,referenceCount:2,plan:"从窗光切到碗沿。",error:null,
        createdAt:date,updatedAt:date,status:"review",asset:null,workId:null};
    } else if (job && request.method() === "POST") {
      job = {...job,plan:request.postDataJSON().plan,status:"rendering"};
    } else if (job?.status === "rendering") {
      job = {...job,status:"succeeded",asset:{id:"fixture",name:"生成短片.mp4",kind:"video",url:"/a2/bowl-arrives.mp4",
        durationFrames:270,width:540,height:960}};
    }
    await route.fulfill({json:{job}});
  });
  const entryPath = (entryKind === "online" ? "/s/" + shop.merchant.id : "/t/" + card) + "/video";
  const initialLibrary = page.waitForResponse(response => new URL(response.url()).pathname === "/api/a2/library"
    && response.request().method() === "GET");
  await page.goto(entryPath);
  const libraryResponse = await initialLibrary;
  expect(libraryResponse.ok(), await libraryResponse.text()).toBe(true);
  card = new URL(libraryResponse.url()).searchParams.get("cardId")!;
  expect(card).toBeTruthy();
  if (entryKind === "online") expect(card).not.toBe(shop.cards[0].cardId);
  else expect(card).toBe(shop.cards[0].cardId);
  await expect(page.getByRole("heading", {name:"AI 帮我出片", level:1})).toBeVisible();
  await expect(page.getByRole("button",{name:"AI 自由发挥"})).toHaveAttribute("aria-pressed","true");
  await expect(page.getByRole("button",{name:"移除商家入口实拍"})).toHaveCount(0);
  await expect(page.getByText(/阿里云百炼，无需参考照片/)).toBeVisible();
  await page.getByRole("button",{name:"美食特写"}).click();
  await page.getByLabel("拍摄想法").fill("筷子挑起面条，保留环境声");
  await page.getByText("片尾设置", {exact:true}).click();
  await page.getByLabel(/片尾显示店名/).check();
  await page.getByText("我的创作母版", {exact:true}).click();
  await page.getByRole("button",{name:"将当前设置存为母版"}).click();
  await page.getByLabel("新母版名称").fill("安静的午饭");
  await page.getByRole("button",{name:"保存母版",exact:true}).click();
  await page.reload();
  await page.getByText("我的创作母版", {exact:true}).click();
  await page.getByLabel("套用创作母版").selectOption({label:"安静的午饭"});
  await expect(page.getByRole("button",{name:"美食特写"})).toHaveAttribute("aria-pressed","true");
  await expect(page.getByLabel("拍摄想法")).toHaveValue("筷子挑起面条，保留环境声");
  await page.getByText("片尾设置", {exact:true}).click();
  await page.getByLabel("片尾门店标识").selectOption("store-logo");
  await page.getByRole("button",{name:"选择或上传照片"}).click();
  await page.getByRole("button",{name:"门店提供"}).click();
  await page.getByRole("button",{name:"商家入口实拍 · 门店门头"}).click();
  await page.getByRole("button",{name:"我的照片"}).click();
  await page.getByLabel("上传出片参考照片").setInputFiles({name:"我的面.webp",mimeType:"image/webp",buffer:await readFile("public/a2/beef.webp")});
  await expect(page.getByRole("dialog",{name:"选择参考素材"}).getByRole("button",{name:"我的面.webp",exact:true})).toHaveAttribute("aria-pressed","true");
  await page.getByRole("button",{name:"完成选择"}).click();
  await expect(page.getByText(/所选参考照片将发送至阿里云百炼/)).toBeVisible();
  await page.getByLabel("我的面.webp的参考用途").selectOption("storefront");
  await page.getByRole("button",{name:"先看分镜"}).click();
  await expect(page.getByRole("textbox",{name:"分镜与拍摄提示"})).toHaveValue("从窗光切到碗沿。");
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({cardId:card,mode:"review",merchantPhotoIds:["store-window"],
    customerAssetIds:[expect.any(String)],overlay:{shopName:true,logoPhotoId:"store-logo"}});
  expect(received[0]).not.toHaveProperty("autoCreative");
  expect(Object.values(received[0].customerRoles as Record<string, string>)).toEqual(["storefront"]);
  const personalLibrary = await readLibrary(page, card);
  expect(personalLibrary.assets.map(asset => asset.id)).toEqual(expect.arrayContaining(received[0].customerAssetIds as string[]));
  // 新创作不沿用上一条的照片，原分镜仍能从历史记录恢复。
  await page.getByRole("button",{name:"创作另一条"}).click();
  await expect(page.getByText("已选 0 / 4")).toBeVisible();
  await expect(page.getByLabel("拍摄想法")).toHaveValue("");
  await page.getByRole("button",{name:"我的成片",exact:true}).click();
  await page.getByRole("button",{name:"查看任务"}).click();
  await expect(page).toHaveURL(url => url.searchParams.get("job") === jobId);
  await page.reload();
  await expect(page).toHaveURL(url => url.pathname === entryPath && url.searchParams.get("job") === jobId);
  await expect(page.getByRole("textbox",{name:"分镜与拍摄提示"})).toHaveValue("从窗光切到碗沿。");
  await page.getByRole("textbox",{name:"分镜与拍摄提示"}).fill("从我拍的碗沿开始，镜头移向窗边。");
  await page.getByRole("button",{name:"确认分镜并生成"}).click();
  await expect(page.getByRole("link",{name:"下载 MP4"})).toHaveAttribute("href","/a2/bowl-arrives.mp4");
  expect(job?.plan).toContain("从我拍的碗沿开始");
  await page.reload();
  await expect(page).toHaveURL(url => url.pathname === entryPath && url.searchParams.get("job") === jobId);
  const downloadReady = page.waitForEvent("download");
  await page.getByRole("link",{name:"下载 MP4",exact:true}).click();
  const downloaded = await downloadReady;
  expect(await downloaded.failure()).toBeNull();
  expect(downloaded.suggestedFilename()).toBe(shop.merchant.name + "-到店短片.mp4");
  await page.getByRole("button",{name:"创作另一条"}).click();
  await expect(page.getByRole("button",{name:"直接生成短片"})).toBeVisible();
  await expect(page).toHaveURL(url => url.pathname === entryPath && !url.searchParams.has("job"));
});
}

test("新版时间线的定时字幕可修改、撤销、重做并保存为可独立套用的工程母版", async ({ page,register })=>{
  test.setTimeout(150_000);
  const shop=await register("时间线验收");const card=shop.cards[0].cardId;
  await page.goto("/t/"+card+"/video");
  await c1FromCard(page, card, "tap", "new");
  await page.getByLabel("选择上传文件").setInputFiles({name:"抬碗.mp4",mimeType:"video/mp4",buffer:await readFile("public/a2/bowl-arrives.mp4")});
  await expect(page.getByRole("button",{name:/抬碗.mp4/})).toHaveAttribute("aria-pressed","true");
  await page.getByRole("textbox",{name:"作品名称"}).fill("我的定时字幕");
  await page.getByRole("button",{name:"开始剪辑"}).click();
  await expect(page.getByRole("region",{name:"剪辑工作区"})).toBeVisible({timeout:30_000});
  await openTools(page,"字幕");
  await page.getByLabel("新字幕",{exact:true}).fill("今天的牛肉面");
  await page.getByLabel("字幕开始（秒）").fill("2");await page.getByLabel("字幕结束（秒）").fill("4");
  await page.getByRole("button",{name:"添加字幕",exact:true}).click();
  const track=page.getByRole("group",{name:"字幕轨"});
  await expect(track.getByRole("button",{name:/今天的牛肉面/})).toBeVisible({timeout:15_000});
  await page.getByLabel("修改字幕",{exact:true}).fill("今日手作");
  await page.getByRole("button",{name:"应用字幕修改"}).click();
  await expect(track.getByRole("button",{name:/今日手作/})).toBeVisible();
  await closeTools(page);
  await page.getByRole("button",{name:"撤销",exact:true}).click();
  await expect(track.getByRole("button",{name:/今天的牛肉面/})).toBeVisible();
  await page.getByRole("button",{name:"重做",exact:true}).click();
  await expect(track.getByRole("button",{name:/今日手作/})).toBeVisible();
  await page.getByRole("button",{name:"更多项目操作"}).click();
  await page.getByRole("button",{name:"另存为我的母版"}).click();
  await page.getByLabel("保存的母版名称").fill("两秒字幕母版");
  await page.getByRole("button",{name:"确认保存母版"}).click();
  await expect(page.getByText(/工程母版已保存/)).toBeVisible();
  await page.getByRole("button",{name:"返回我的剪辑"}).click();
  await page.getByRole("button",{name:"样片与素材"}).click();
  await page.getByRole("button",{name:"我的母版",exact:true}).click();
  await page.getByRole("button",{name:"套用母版",exact:true}).click();
  await expect(page.getByRole("heading",{name:"两秒字幕母版 · 新作品"})).toBeVisible();
  await expect(page.getByRole("group",{name:"字幕轨"}).getByRole("button",{name:/今日手作/})).toBeVisible();
});

test("AI 换背景完成后自动落到原片段，预览指令与中途修改保留决定权", async ({page, register}) => {
  test.setTimeout(90_000);
  const shop = await register("背景时间线");
  const card = shop.cards[0].cardId;
  await page.goto("/t/" + card + "/video");
  await c1FromCard(page, card, "tap", "new");
  const file = await readFile("public/a2/bowl-arrives.mp4");
  await page.getByLabel("选择上传文件").setInputFiles({name:"原镜头.mp4", mimeType:"video/mp4", buffer:file});
  await page.getByRole("button", {name:"开始剪辑"}).click();
  await expect(page.getByRole("region",{name:"剪辑工作区"})).toBeVisible({timeout:20_000});
  const derived = await page.request.post("/api/a2/assets", {multipart:{file:{name:"提取主体后.mp4",mimeType:"video/mp4",buffer:file}}});
  expect(derived.status()).toBe(201);
  const {asset} = await derived.json();
  const [work] = (await readLibrary(page, card)).works;
  const endpoint = "/api/a2/library/" + work.id + "/editor";
  const read = async () => (await (await page.request.get(endpoint)).json()).project;
  const original = (await read()).clips[0];
  const jobs: string[] = [];
  let finish = false;
  // Exercise the real timeline with deterministic asynchronous model replies.
  // 编辑器会在请求中附上当前点位，按路径匹配以继续隔离模型调用。
  await page.route(url => url.pathname === endpoint, async route => {
    const body = route.request().method() === "POST" ? route.request().postDataJSON() : null;
    if (!body?.instruction) return route.continue();
    await route.fulfill({json:{project:await read(),cutout:{clipId:original.id,subject:"people",background:{kind:"color",value:"#0000ff"},previewOnly:body.instruction.includes("预览")}}});
  });
  await page.route("**/api/a2/cutout*", async route => {
    if (route.request().method() === "POST") {
      const id = randomUUID(); jobs.push(id);
      return route.fulfill({status:202,json:{job:{id,status:"queued"}}});
    }
    const id = new URL(route.request().url()).searchParams.get("id");
    return route.fulfill({json:{job:finish ? {id,status:"succeeded",asset} : {id,status:"running"}}});
  });
  const ask = async (instruction:string) => {
    finish = false;
    const count = jobs.length;
    await openTools(page,"AI 帮我剪");
    await page.getByRole("textbox", {name:"AI 帮我剪"}).fill(instruction);
    await page.getByRole("button", {name:"执行剪辑"}).click();
    await expect.poll(() => jobs.length).toBe(count + 1);
  };
  const assetId = async () => (await read()).clips[0].assetId;
  await ask("把人物背景改成蓝色");
  await openTools(page,"片段");
  finish = true;
  await expect.poll(assetId,{timeout:15_000}).toBe(asset.id);
  await closeTools(page);
  await page.getByRole("button",{name:"撤销",exact:true}).click();
  await expect.poll(assetId).toBe(original.assetId);

  await ask("只预览蓝色背景");
  finish = true;
  await openTools(page,"背景");
  const confirm = page.getByRole("button", {name:"将结果用于原片段"});
  await expect(confirm).toBeEnabled({timeout:10_000});
  expect(await assetId()).toBe(original.assetId);
  await confirm.click();
  await expect.poll(assetId).toBe(asset.id);
  await closeTools(page);
  await page.getByRole("button",{name:"撤销",exact:true}).click();
  await expect.poll(assetId).toBe(original.assetId);

  await ask("把人物背景改成蓝色");
  await openTools(page,"字幕");
  await page.getByLabel("新字幕",{exact:true}).fill("处理中仍可继续编辑");
  await page.getByRole("button",{name:"添加字幕",exact:true}).click();
  await expect(page.getByRole("group",{name:"字幕轨"})).toBeVisible();
  finish = true;
  await openTools(page,"背景");
  await expect(page.getByText(/处理期间作品已有修改/)).toBeVisible({timeout:10_000});
  expect(await assetId()).toBe(original.assetId);
});

test("A2 先看分镜的响应晚于返回经营总览时，工作台地址不追加 job", async ({ page, register }) => {
  const shop = await register("分镜慢响应");
  const cardId = shop.cards[0].cardId;
  const submitted = Promise.withResolvers<Route>();
  await page.route("**/api/a2/generations**", route => {
    if (route.request().method() === "POST") {
      submitted.resolve(route);
      return;
    }
    const photo = { id: "store-window", name: "门店实拍", url: "/a2/window.webp", role: "storefront" };
    return route.fulfill({ json: { jobs: [], merchantPhotos: [photo], logos: [] } });
  });
  await page.goto("/agents/tap-video?card=" + cardId);
  await page.getByRole("button", { name: "先看分镜" }).click();
  const post = await submitted.promise;
  expect(post.request().postDataJSON()).toMatchObject({
    cardId, mode: "review", autoCreative: true, intent: "", merchantPhotoIds: [], customerAssetIds: [],
  });

  const menu = page.getByRole("button", { name: "打开工作台导航" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("link", { name: "经营总览" }).click();
  await expect(page).toHaveURL("/merchant");
  await expect(page.getByRole("heading", { name: "经营总览", level: 1 })).toBeVisible();

  const date = new Date().toISOString();
  const job: A2GenerationJob = {
    id: randomUUID(), cardId, mode: "review", status: "review", intent: "拍摄门店", plan: "从窗边推近。",
    createdAt: date, updatedAt: date, workId: null, asset: null, error: null,
  };
  // 在新页面已经可用后才放行，等待响应体到达和浏览器处理回调，避免只断言放行前的 URL。
  await post.fulfill({ json: { job } });
  const response = await post.request().response();
  expect(response?.ok()).toBe(true);
  await response!.finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page).toHaveURL("/merchant");
});

/** 使用内置样片在当前浏览器的匿名资料库保存真实作品。 */
async function createSampleWork(page: Page, card: string): Promise<A2Record> {
  await readLibrary(page, card);
  const created = await page.request.post("/api/a2/library", { data: {
    name: "旧时午饭", kind: "work", cardId: card, platform: "douyin",
    shots: [{ id: "one", assetId: "noodle-beef", startFrame: 0, durationFrames: 90, text: "", muted: true, replaceable: false, fit: "cover" }],
  } });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()).record;
}

test("工作台 A2 从同店另一点位打开 C1 旧作品，返回项目库保留来源和当前点位", async ({ page, request, register }) => {
  const shop = await register("双点位剪辑", "noodle");
  const { cards } = await saveStore(request, {
    ...shop, cards: [shop.cards[0], {
      ...shop.cards[0], cardId: "", pointId: randomUUID(), pointType: "table", pointLabel: "窗边桌台",
    }],
  });
  const original = cards[0].cardId;
  const current = cards[1].cardId;
  expect(current).not.toBe(original);
  const work = await createSampleWork(page, original);
  const entry = "/agents/tap-video?shop=" + shop.merchant.id + "&card=" + current;
  const isLibrary = (url: URL) => url.pathname === "/agents/content-workspace"
    && url.searchParams.get("from") === "workspace-a2" && url.searchParams.get("card") === current
    && url.searchParams.get("contentScope") === "customer" && url.searchParams.get("shop") === shop.merchant.id;

  await page.goto(entry);
  await page.getByRole("link", { name: "打开剪辑台" }).click();
  await expect(page).toHaveURL(isLibrary);
  await page.getByRole("link", { name: /旧时午饭/ }).click();
  await expect(page).toHaveURL(url => url.pathname === "/agents/content-workspace/projects/" + work.id);
  await expect(page.getByRole("heading", { name: work.name, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回项目库" }).click();
  await expect(page).toHaveURL(isLibrary);
  await page.getByRole("link", { name: "返回碰卡出片" }).click();
  await expect(page).toHaveURL(entry);
  await expect(page.getByRole("link", { name: "返回工作台" })).toHaveAttribute("href", "/merchant?shop=" + shop.merchant.id);
  expect((await readLibrary(page, current)).works).toContainEqual(expect.objectContaining({ id: work.id, cardId: original }));
});

test("工作台与碰卡 A2 的历史成片精剪后回到各自入口的同一任务", async ({ page, register }) => {
  const shop = await register("成片来源验证", "noodle");
  const card = shop.cards[0].cardId;
  const work = await createSampleWork(page, card);
  const jobId = randomUUID();
  expect(work.id).not.toBe(jobId);
  const date = "2026-01-01T12:00:00.000Z";
  const earlier: A2GenerationJob = {
    id: jobId, cardId: card, workId: work.id, status: "succeeded", mode: "auto",
    createdAt: date, updatedAt: date, intent: "旧时午饭", error: null, plan: "推近午餐特写。",
    asset: {id: "movie", kind: "video", name: "午餐原片", url: "/a2/bowl-arrives.mp4", durationFrames: 270, width: 540, height: 960},
  };
  const later: A2GenerationJob = {
    ...earlier, id: randomUUID(), mode: "review", status: "review", workId: null, asset: null, intent: "较新的任务",
    createdAt: "2026-01-02T12:00:00.000Z", updatedAt: "2026-01-02T12:00:00.000Z",
  };
  // 保留真实的设备、点位和剪辑工程，只为已归档的生成任务补入测试来源关系。
  await page.route(url => url.pathname === "/api/a2/generations", route =>
    route.fulfill({json: { jobs: [later, earlier], merchantPhotos: [], logos: [] }}));
  await page.route(url => url.pathname === "/api/a2/projects/" + work.id, async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const context = await response.json();
    await route.fulfill({response, json: { ...context, sourceJobId: jobId, record: {...context.record, sourceJobId: jobId} }});
  });

  for (const surface of ["workspace", "tap"] as const) {
    const inWorkspace = surface === "workspace";
    const a2Path = inWorkspace ? "/agents/tap-video" : "/t/" + card + "/video";
    const c1Path = (inWorkspace ? "/agents/content-workspace" : "/t/" + card + "/studio") + "/projects/" + work.id;
    const entry = a2Path + (inWorkspace ? "?card=" + card + "&" : "?") + "job=" + jobId;
    await page.goto(entry);
    const edit = page.getByRole("link", {name: inWorkspace ? "去 C1 继续剪辑" : "继续剪辑", exact: true});
    const exit = page.getByRole("button", {name: "返回这条成片"});
    for (const throughHistory of [false, true]) {
      if (throughHistory) await page.getByRole("button", {name: "我的成片", exact: true}).click();
      await edit.click();
      await expect(page).toHaveURL(url => url.pathname === c1Path && url.searchParams.get("job") === jobId);
      await expect(page.getByRole("heading", {name: work.name, exact: true})).toBeVisible();
      await expect(page.locator(".b-workspace-frame")).toHaveCount(inWorkspace ? 1 : 0);
      await exit.click();
      await expect(page).toHaveURL(url => url.pathname === a2Path && url.searchParams.get("job") === jobId
        && (!inWorkspace || url.searchParams.get("card") === card));
      await expect(page.getByRole("link", {name: "下载 MP4"})).toHaveAttribute("href", earlier.asset!.url);
    }
  }
});
