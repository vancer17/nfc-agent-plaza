/** 创作桌前端交互。仅替换请求边界，不发起真实创作任务。 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { studioActionSchema, type StudioAction, type StudioSource, type StudioState } from "@/domain/c1/studio";
import { CreativeStudio } from "./creative-studio";

vi.mock("next/navigation", /** 单元测试不执行页面导航。 */ () => ({
  useRouter: /** 测试中只验证本页交互。 */ () => ({ push: vi.fn() }),
}));

const shops = [{name: "北门书店", cardId: "BOOKS"}];
const sources = ["门口", "新书架", "窗边"].map(/** 按时间倒序的本店原片。 */ (name, i): StudioSource => ({
  jobId: "job" + i, workId: "work" + i, createdAt: "2026-12-29",
  asset: {id: "film" + i, name, kind: "video", width: 1280, height: 720, durationFrames: 240, url: "/film" + i},
}));
const initial: StudioState = {sources, session: null, sessions: [], ready: true};

afterEach(/** 恢复下一用例的真实环境。 */ () => { vi.unstubAllGlobals(); });

/** 记录真实提交报文，模拟响应丢失后的重新发送。 */
function recordSubmissions(): StudioAction[] {
  const actions: StudioAction[] = [];
  vi.stubGlobal("fetch", /** 服务端拒绝时用户输入和引用仍然保留。 */ async (_url: string, init?: RequestInit): Promise<Response> => {
    if (init?.method !== "POST") return Response.json(initial);
    actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json({error: "请重试"}, {status: 503});
  });
  return actions;
}

it("只预览不授权，按输入框明确选择提交，重试复用请求编号", /** 验证选片、授权和请求幂等。 */ async () => {
  const actions = recordSubmissions();
  render(<CreativeStudio shops={shops} cardId="BOOKS"/>);
  const field = await screen.findByRole("textbox");
  expect(screen.queryByLabelText(/移除引用/)).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"预览 窗边"}));
  expect(screen.queryByLabelText("移除引用 窗边")).toBeNull();
  fireEvent.click(screen.getByLabelText("引用 门口"));
  fireEvent.click(screen.getByLabelText("引用 新书架"));
  fireEvent.click(screen.getByLabelText("移除引用 新书架"));
  fireEvent.change(field, {target:{value:"把这条片子剪短一些"}});
  const send = screen.getByLabelText("发送");
  fireEvent.click(send);
  await screen.findByText("请重试");
  expect(actions[0]).toMatchObject({action:"create", assetIds:["film0"], baseVersion:null});
  fireEvent.click(send);
  await waitFor(/** 确认重发时不是新的创作请求。 */ () => expect(actions).toHaveLength(2));
  expect(actions[1]).toEqual(actions[0]);
  expect(field).toHaveValue("把这条片子剪短一些");
});

it("未选择素材也能讨论，修改建议后再发送且不会附带最近成片", /** 纯文字创作保留只读限制。 */ async () => {
  const actions = recordSubmissions();
  render(<CreativeStudio shops={shops} cardId="BOOKS"/>);
  fireEvent.click(await screen.findByText("先聊创意"));
  expect(actions).toHaveLength(0);
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"想两个新书预告的点子"}});
  fireEvent.click(screen.getByLabelText("发送"));
  await screen.findByText("请重试");
  expect(actions[0]).toMatchObject({action:"create", assetIds:[], baseVersion:null, readOnly:true, prompt:"想两个新书预告的点子"});
  fireEvent.click(screen.getByLabelText("取消只讨论"));
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 普通自由对话也允许无素材。 */ () => expect(actions).toHaveLength(2));
  expect(actions[1]).not.toHaveProperty("readOnly");
});

it("回复的时间只定位到当时点评的版本，可以继续点评但不会自动切换创作基础", /** 检查播放器定位和只读提交。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(/** 测试环境无解码器。 */ () => {});
  const actions: StudioAction[] = [];
  const state: StudioState = {...initial, session:{
    id:"job",title:"新书预告",updatedAt:"2026-12-30",assets:[sources[0].asset],adoptedVersion:2,baseVersion:2,
    versions:[1,2].map(/** 旧版本缺少编辑快照仍可点评。 */ version => ({
      version, parentVersion:null, createdAt:"2026-12-30", url:"/v"+version, downloadUrl:"/d"+version,
      width:720, height:1280, durationMs:5000, clips:[], subtitles:[], editable:version===2,
    })),
    turns:[{requestId:"review",createdAt:"2026-12-30",status:"completed",assetIds:[],version:null,baseVersion:2,
      previewVersion:1,readOnly:true,prompt:"点评",reply:"[00:01.25] 开头稍慢，00:03 可以提前，00:08 超界。"}],
  }};
  vi.stubGlobal("fetch", /** 记录请求并模拟已保存对话。 */ async (_url:string, init?:RequestInit): Promise<Response> => {
    if (init?.method === "POST") actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json(state);
  });
  const page = render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="job"/>);
  fireEvent.click(await screen.findByLabelText("定位第 1 版 00:01.25"));
  expect(screen.queryByLabelText("定位第 1 版 00:08")).toBeNull();
  const video = page.container.querySelector("video")!;
  expect(video).toHaveAttribute("src","/v1");
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(1.25);
  expect(actions).toEqual([]);
  fireEvent.click(screen.getByText("只点评"));
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 基础版未被改变。 */ () => expect(actions).toHaveLength(1));
  expect(actions[0]).toMatchObject({action:"create",previewVersion:1,baseVersion:2,readOnly:true});
  await waitFor(/** 回执后保持预览不变。 */ () => expect(screen.getByRole("textbox")).toHaveValue(""));
  expect(page.container.querySelector("video")).toHaveAttribute("src","/v1");
});

it("从出片带入历史原片时只选对应任务；任务丢失时不能意外发送最近两条", /** 验证明确带入的优先级。 */ async () => {
  recordSubmissions();
  const {unmount} = render(<CreativeStudio shops={shops} cardId="BOOKS" jobId="job2"/>);
  expect(await screen.findByLabelText("移除引用 窗边")).toBeVisible();
  expect(screen.queryByLabelText("移除引用 门口")).toBeNull();
  unmount();
  render(<CreativeStudio shops={shops} cardId="BOOKS" jobId="gone"/>);
  fireEvent.change(await screen.findByRole("textbox"), {target:{value:"用这条片子"}});
  expect(screen.getByRole("alert")).toHaveTextContent("这条原片已不可用");
  expect(screen.getByLabelText("发送")).toBeDisabled();
});

it("区分当前版本实际出处与可选店照，只用所选时不传旧版信息", /** 预览店照和版本资料都不自动授权。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const photo = {kind:"image" as const, durationFrames:null, width:640, height:480};
  const sign = {...photo,id:"logo1",logo:true,url:"/sign.png",name:"书店标识"};
  const shop = {...photo,id:"shop1",logo:false,url:"/hall.jpg",name:"阅读大厅"};
  const actions: StudioAction[] = [];
  const state: StudioState = {...initial, shopPhotos:[shop,sign], session:{
    id:"job",title:"新书",updatedAt:"2026-12-30",assets:[sources[0].asset,sign],adoptedVersion:1,baseVersion:1,turns:[],
    versions:[{version:1, parentVersion:null, createdAt:"2026-12-30",url:"/v1",downloadUrl:"/d1",width:720,height:1280,
      durationMs:5000, subtitles:[], editable:true, logoId:sign.id,
      clips:[{id:"shot-1",assetId:"film0",startMs:0,endMs:5000,sourceStartMs:0,sourceEndMs:5000,label:"门口"}]}],
  }};
  vi.stubGlobal("fetch", /** 模拟本店已经提交过授权成片。 */ async (_url:string, init?:RequestInit): Promise<Response> => {
    if (init?.method === "POST") actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="job"/>);
  const dialog = await screen.findByLabelText<HTMLDialogElement>("成片资料来源",{selector:"dialog"});
  dialog.showModal = /** 测试环境不支持原生模态框。 */ () => { dialog.open = true; };
  dialog.close = /** 测试环境不支持原生关闭。 */ () => { dialog.open = false; };
  fireEvent.click(screen.getByText("用到的资料"));
  expect(dialog).toHaveTextContent("碰卡出片 · 镜头 1");
  expect(dialog).toHaveTextContent("书店标识");
  expect(dialog).not.toHaveTextContent("阅读大厅");
  fireEvent.click(screen.getByLabelText("关闭资料来源"));
  fireEvent.click(screen.getByLabelText("预览 阅读大厅"));
  expect(screen.queryByLabelText("移除引用 阅读大厅")).toBeNull();
  fireEvent.click(screen.getByLabelText("引用 阅读大厅"));
  fireEvent.click(screen.getByText("只用所选"));
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"做一条阅读环境短片"}});
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 显式限制助手可看到的素材。 */ () => expect(actions).toHaveLength(1));
  expect(actions[0]).toMatchObject({action:"create",assetIds:[shop.id],onlySelected:true,baseVersion:1});
  expect(actions[0]).not.toHaveProperty("previewVersion");
  expect(actions[0]).not.toHaveProperty("reference");
});

it("删除作品须二次确认，活跃任务不可删，删除其他作品保留当前创作", /** 只有确认后发送指定作品的删除请求。 */ async () => {
  const current = {id:"active",title:"片头",updatedAt:"2026-12-30"};
  const state: StudioState = {...initial, sessions:[current,{...current,id:"old",title:"旧稿"}], session:{
    ...current, assets:[sources[0].asset], versions:[], baseVersion:null, adoptedVersion:null,
    turns:[{requestId:"active",status:"running",prompt:"剪片头",reply:"创作中",assetIds:[],
      baseVersion:null,version:null,createdAt:"2026-12-30"}],
  }};
  const deleted: string[] = [];
  vi.stubGlobal("fetch", /** 只针对删除操作返回空回执。 */ async (url:string, init?:RequestInit): Promise<Response> => {
    if (init?.method !== "DELETE") return Response.json(state);
    deleted.push(url);
    return new Response(null,{status:204});
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="active"/>);
  const dialog = await screen.findByLabelText<HTMLDialogElement>("创作记录",{selector:"dialog"});
  dialog.showModal = /** 测试环境不支持原生模态框。 */ () => { dialog.open = true; };
  fireEvent.click(screen.getByRole("button",{name:"创作记录"}));
  fireEvent.click(screen.getByLabelText("删除作品 片头"));
  expect(screen.getByText("确认删除")).toBeDisabled();
  fireEvent.click(screen.getByText("取消"));
  fireEvent.click(screen.getByLabelText("删除作品 旧稿"));
  expect(dialog).toHaveTextContent("碰卡出片的原片会保留。此操作无法撤销");
  expect(deleted).toEqual([]);
  fireEvent.click(screen.getByText("确认删除"));
  expect(await screen.findByLabelText("删除作品 片头")).toBeVisible();
  expect(screen.queryByLabelText("删除作品 旧稿")).toBeNull();
  expect(deleted).toEqual(["/api/c1/studio?cardId=BOOKS&sessionId=old"]);
});

it("回看旧稿不覆盖采用版，续改会连同该版的字幕标识和本轮附件顺序发送", /** 验证发送指向用户所看的稿件。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(/** 测试环境没有解码器。 */ () => {});
  const actions: StudioAction[] = [];
  const state: StudioState = {...initial, session: {
    id:"session", title: "周末新书预告", updatedAt: "2026-12-30", assets: [sources[0].asset], turns: [],
    adoptedVersion: 2, baseVersion: 2, versions: [1,2].map(/** 两版文案和可编辑字幕不同。 */ version => ({
      version, parentVersion: version === 1 ? null : 1, createdAt: "2026-12-30",
      url: "/video/" + version, downloadUrl: "/download/" + version, durationMs: 6000,
      width: 720, height: 1280, editable: true, clips: [],
      subtitles: [{id:"sub" + version, startMs:4000, endMs:6000, text:"新书第" + version + "辑"}],
      effects: version === 1 ? [{kind:"text_rise",targetId:"sub1",durationMs:500}] : [],
    })),
  }};
  vi.stubGlobal("fetch", /** 按明确操作分别更新续改或采用状态。 */ async (_url: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST" && state.session) {
      const action = studioActionSchema.parse(JSON.parse(String(init.body)));
      actions.push(action);
      if (action.action === "branch") state.session.baseVersion = action.version;
      if (action.action === "adopt") state.session.adoptedVersion = action.version;
    }
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="session"/>);
  fireEvent.click(await screen.findByRole("button", {name:"版本"}));
  fireEvent.click(screen.getByRole("button", {name:/第 1 版/}));
  fireEvent.click(screen.getByRole("button", {name:"新书第1辑 · 字幕上浮"}));
  expect(screen.getByLabelText("清除片段引用")).toHaveTextContent("字幕上浮");
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"这句改成周末到店"}});
  expect(screen.getByLabelText("发送")).toBeDisabled();
  expect(actions).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", {name:"从第 1 版继续"}));
  await screen.findByText("接着第 1 版改");
  expect(screen.getByText("已采用第 2 版")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"素材"}));
  fireEvent.click(screen.getByLabelText("引用 窗边"));
  fireEvent.click(screen.getByLabelText("引用 新书架"));
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 等待本轮引用提交完成。 */ () => expect(screen.getByRole("textbox")).toHaveValue(""));
  expect(actions).toEqual([
    {action:"branch", version:1},
    expect.objectContaining({action:"create", baseVersion:1, assetIds:["film2","film1"], reference:{version:1, kind:"subtitle", id:"sub1"}}),
  ]);
  fireEvent.click(screen.getByRole("button", {name:"采用这版"}));
  expect(await screen.findByText("已采用第 1 版")).toBeVisible();
});

it.each(["approve", "decline"] as const)("等待额外付费时只提交显式选择和当前报价标识 %s", /** 不允许回车、预览和重试触发购买。 */ async action => {
  const requestId = crypto.randomUUID(), quoteId = crypto.randomUUID();
  const actions: StudioAction[] = [];
  const state: StudioState = {...initial, session: {
    id:"session", title:"新书简介", updatedAt:"2026-12-30", assets:[sources[0].asset],
    versions:[], baseVersion:null, adoptedVersion:null,
    turns:[{requestId, prompt:"给这段加介绍", reply:"可以添加旁白。", createdAt:"2026-12-30", status:"confirming",
      version:null, baseVersion:null, assetIds:[], quote:{id:quoteId, currency:"CNY", costFen:123,
        kind:"voice", description:"朗读「周末来店，一起读新书」"}}],
  }};
  vi.stubGlobal("fetch", /** 决策后改为停止或已排队。 */ async (_url:string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST" && state.session) {
      const choice = studioActionSchema.parse(JSON.parse(String(init.body)));
      actions.push(choice);
      state.session.turns[0].status = choice.action === "approve" ? "queued" : "stopped";
    }
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="session"/>);
  const quote = await screen.findByRole("region", {name:"确认额外费用"});
  expect(quote).toHaveTextContent("朗读「周末来店，一起读新书」");
  expect(quote).toHaveTextContent("费用上限 1.23 元（CNY）");
  expect(screen.queryByLabelText("发送")).toBeNull();
  fireEvent.keyDown(quote, {key:"Enter"});
  fireEvent.click(screen.getByLabelText("预览 窗边"));
  expect(actions).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", {name:action === "approve" ? "确认并生成" : "放弃"}));
  await waitFor(/** 只有服务端响应决定是否结束等待。 */ () => expect(quote).not.toBeInTheDocument());
  expect(actions).toEqual([{action, requestId, quoteId}]);
  expect(screen.getByLabelText(action === "approve" ? "停止创作" : "发送")).toBeVisible();
});

it("生成画面与配音只在当前稿中可见，试听不发送，修改按生成素材引用", /** 引用跟随版本而非原片列表。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const actions: StudioAction[] = [];
  const state: StudioState = {...initial, session: {
    id:"session", title:"新书的声音", updatedAt:"2026-12-30", assets:[sources[0].asset], turns:[],
    adoptedVersion:1, baseVersion:2, versions:[1,2].map(/** 新一版增加插画和旁白。 */ version => ({
      version, parentVersion:version === 1 ? null : 1, createdAt:"2026-12-30",
      url:"/video/" + version, downloadUrl:"/download/" + version, durationMs:6000, width:720, height:1280,
      editable:true, clips:[], subtitles:[], generated:version === 1 ? [] : [
        {id:"story", kind:"voice", url:"/voice.wav", name:"片尾介绍", durationMs:3000},
        {id:"art", kind:"illustration", url:"/art.webp", name:"书架"},
      ],
    })),
  }};
  vi.stubGlobal("fetch", /** 只记录用户点击提交的明确指令。 */ async (_url:string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="session"/>);
  fireEvent.click(await screen.findByLabelText("预览插画 书架"));
  expect(screen.getByRole("img", {name:"书架"})).toHaveAttribute("src", expect.stringMatching(/\/art\.webp$/));
  fireEvent.click(screen.getByLabelText("预览AI 配音 片尾介绍"));
  expect(screen.getByLabelText("试听 AI 配音")).toHaveAttribute("src", "/voice.wav");
  expect(screen.getByLabelText("试听 AI 配音")).not.toHaveAttribute("autoplay");
  fireEvent.click(screen.getByRole("button", {name:"引用修改"}));
  expect(screen.getByLabelText("清除片段引用")).toHaveTextContent("第 2 版 · 片尾介绍");
  expect(actions).toHaveLength(0);
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"这里说得慢一点"}});
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 本轮只引用配音，不重新提交之前的原片。 */ () => expect(actions).toHaveLength(1));
  expect(actions[0]).toMatchObject({action:"create", baseVersion:2, assetIds:[],
    reference:{kind:"generated",version:2,id:"story"}});
  fireEvent.click(screen.getByRole("button", {name:"版本"}));
  fireEvent.click(screen.getByRole("button", {name:/第 1 版/}));
  fireEvent.click(screen.getByRole("button", {name:"素材"}));
  expect(screen.queryByLabelText("预览AI 配音 片尾介绍")).toBeNull();
});

it("按建议改稿时还原点评对象，允许发送前查看引用", /** 验证不会注入示例剪法或直接提交。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(/** 测试环境没有解码器。 */ () => {});
  const actions: StudioAction[] = [];
  const reference = {version:1,kind:"subtitle" as const,id:"label"};
  const state: StudioState = {...initial,session:{
    id:"job",title:"新书预告",updatedAt:"2026-12-30",assets:[sources[0].asset],adoptedVersion:null,baseVersion:1,
    versions:[{version:1,parentVersion:null,createdAt:"2026-12-30",url:"/v",downloadUrl:"/d",width:720,height:1280,
      durationMs:5000,clips:[],subtitles:[{id:"label",text:"新书",startMs:100,endMs:900}],editable:true}],
    turns:[{requestId:"review",createdAt:"2026-12-30",status:"completed",assetIds:["film0"],version:null,baseVersion:1,
      previewVersion:1,readOnly:true,prompt:"这句合适吗",reply:"建议改为新书上架",reference}],
  }};
  vi.stubGlobal("fetch", /** 模拟先前的点评。 */ async (_url:string, init?:RequestInit): Promise<Response> => {
    if (init?.method === "POST") actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="job"/>);
  fireEvent.click(await screen.findByText("按建议改一版"));
  expect(screen.getByLabelText("清除片段引用")).toBeVisible();
  expect(screen.getByLabelText("移除引用 门口")).toBeVisible();
  expect(actions).toEqual([]);
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 引用和请求各自传递。 */ () => expect(actions[0]).toMatchObject({
    action:"create",prompt:"按刚才的建议改一版。",reference,assetIds:["film0"],previewVersion:1,baseVersion:1,
  }));
});

it("附口播稿只传当轮预览版号，不传正文也不自动沿用", /** 校验主动附上、移除和发送后复位。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(/** 测试环境没有解码器。 */ () => {});
  const actions: StudioAction[] = [];
  const state: StudioState = {...initial,session:{
    id:"job",title:"书评",updatedAt:"2026-12-30",assets:[sources[0].asset],adoptedVersion:null,baseVersion:1,turns:[],
    versions:[{version:1,parentVersion:null,createdAt:"2026-12-30",url:"/v",downloadUrl:"/d",width:720,height:1280,
      durationMs:5000,clips:[],subtitles:[],transcript:[{id:"speech-1",text:"转写正文",startMs:0,endMs:900}],editable:true}],
  }};
  vi.stubGlobal("fetch", /** 模拟已完成本地识别的预览版。 */ async (_url:string, init?:RequestInit): Promise<Response> => {
    if (init?.method === "POST") actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="job"/>);
  fireEvent.click(await screen.findByText("附口播稿"));
  fireEvent.click(screen.getByLabelText("移除口播稿"));
  fireEvent.click(screen.getByText("附口播稿"));
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"润色一下"}});
  fireEvent.click(screen.getByLabelText("发送"));
  await screen.findByText("附口播稿");
  expect(actions[0]).toMatchObject({transcriptVersion:1,previewVersion:1});
  expect(JSON.stringify(actions)).not.toContain("转写正文");
  fireEvent.click(screen.getByText("只点评"));
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 两次提交分别核对。 */ () => expect(actions).toHaveLength(2));
  expect(actions[1]).not.toHaveProperty("transcriptVersion");
});

it("本轮只有候选时支持试听和明确引用，预览不改变基础稿也不会自动提交", /** 使用真实对话框与播放器。 */ async () => {
  const item = {id:"c-"+crypto.randomUUID(),name:"翻书声",kind:"effect" as const,durationMs:600,url:"/paper.wav"};
  const state:StudioState = {...initial,session:{
    id:"job",title:"新书",updatedAt:"2026-12-30",assets:[],versions:[],baseVersion:null,adoptedVersion:null,
    turns:[{requestId:crypto.randomUUID(),prompt:"先听听翻书声",reply:"已制作。",createdAt:"2026-12-30",
      status:"completed",version:null,baseVersion:null,assetIds:[],candidates:[item]}],
  }};
  const actions: StudioAction[] = [];
  vi.stubGlobal("fetch", /** 记录实际交付给业务的请求。 */ async (_url:string, init?:RequestInit):Promise<Response> => {
    if (init?.method === "POST") actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json(state);
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="job"/>);
  fireEvent.click(await screen.findByRole("button",{name:"试听 · 翻书声"}));
  expect(screen.getByLabelText("试听 音效")).toHaveAttribute("src",item.url);
  expect(screen.getByLabelText("试听 音效")).not.toHaveAttribute("autoplay");
  fireEvent.click(screen.getByRole("button",{name:"引用修改"}));
  expect(screen.getByLabelText("移除候选引用")).toHaveTextContent(item.name);
  expect(actions).toHaveLength(0);
  fireEvent.change(screen.getByRole("textbox"),{target:{value:"音量减半"}});
  fireEvent.click(screen.getByLabelText("发送"));
  await waitFor(/** 明确提交后只使用候选标识。 */ () => expect(actions[0]).toMatchObject({
    action:"create",baseVersion:null,candidateId:item.id,prompt:"音量减半",
  }));
});

it("多稿提交固定母稿，不带未发送内容或样式原件，失败重试整组复用同一请求", /** 保留编辑框并单独执行多稿。 */ async () => {
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype,"pause").mockImplementation(/** 测试页面不播放视频。 */ () => {});
  const brand = {id:crypto.randomUUID(),revision:2,name:"书香",typography:{
    typeface:"NotoSerif" as const,font_size:36,font_color:[255,180,100,255],bg_color:[0,0,0],
    margin_bottom:180,stroke_color:[0,0,0,255],stroke_width:2,
  }};
  const state:StudioState = {...initial,brands:[brand],session:{
    id:"job",title:"新书",updatedAt:"2026-12-30",assets:[sources[0].asset],baseVersion:2,adoptedVersion:1,turns:[],
    versions:[{version:2,parentVersion:1,createdAt:"2026-12-30",url:"/v2",downloadUrl:"/d2",
      width:720,height:1280,durationMs:5000,clips:[],subtitles:[],editable:true}],
  }};
  const actions:StudioAction[] = [];
  vi.stubGlobal("fetch", /** 丢失响应后不清空本批创作方向。 */ async (_url:string, init?:RequestInit):Promise<Response> => {
    if (init?.method !== "POST") return Response.json(state);
    actions.push(studioActionSchema.parse(JSON.parse(String(init.body))));
    return Response.json({error:"请重试"},{status:503});
  });
  render(<CreativeStudio shops={shops} cardId="BOOKS" sessionId="job"/>);
  const input = await screen.findByLabelText("向创作助手描述要求");
  fireEvent.change(input,{target:{value:"暂存的想法"}});
  fireEvent.click(screen.getByText("多稿"));
  expect(screen.getByText("制作 1 份候选")).toBeDisabled();
  fireEvent.click(screen.getByText("本店风格"));
  fireEvent.click(screen.getByText("套用风格"));
  expect(screen.getByText("制作 1 份候选")).toBeEnabled();
  fireEvent.change(screen.getByLabelText("候选 1 画幅"),{target:{value:"16:9"}});
  fireEvent.click(screen.getByText("添加候选"));
  fireEvent.change(screen.getByLabelText("候选 2 创作要求"),{target:{value:"加快节奏"}});
  const send = screen.getByText("制作 2 份候选");
  fireEvent.click(send);
  await screen.findByText("请重试");
  expect(actions[0]).toEqual({
    action:"variants",requestId:expect.any(String),baseVersion:2,items:[{aspect:"16:9"},{direction:"加快节奏"}],
    brand:{id:brand.id,revision:2},
  });
  fireEvent.click(send);
  await waitFor(/** 保留整组幂等键。 */ () => expect(actions).toHaveLength(2));
  expect(actions[1]).toEqual(actions[0]);
  fireEvent.click(screen.getByLabelText("返回创作助手"));
  expect(screen.getByLabelText("向创作助手描述要求")).toHaveValue("暂存的想法");
});
