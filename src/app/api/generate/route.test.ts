// @vitest-environment node
/**
 * A1 草稿 API 契约测试。门店校验和生成逻辑经过真实路由，仅替换 SDK 的模型调用。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoOutputGeneratedError } from "ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewDraftResponseSchema, type ReviewDraftRequest } from "@/domain/a1/schema";
import { createShop, saveShop } from "@/server/shops/store";
import { register } from "@/server/auth/accounts";
import { configureRestaurant } from "../../../../test/fixtures/restaurant";
import { POST } from "./route";

const generate = vi.hoisted(() => vi.fn());
vi.mock("ai", async (original) => ({
  ...(await original<typeof import("ai")>()),
  generateText: generate,
}));

const directory = mkdtempSync(join(tmpdir(), "a1-generate-"));
const requestId = "0d857a26-1990-4f3d-9349-91d4f9340eb9";
let cardId: string;

beforeAll(() => {
  vi.stubEnv("SHOP_DATA_DIR", directory);
  const shop = createShop("test", { name: "青禾小馆", category: "restaurant" });
  cardId = saveShop("test", shop.merchant.id, configureRestaurant(shop)).cards[0].cardId;
});
beforeEach(() => {
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("ALIBABA_API_KEY", "unit-test");
  generate.mockReset();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** 通过真实 HTTP 入口发起一次评价生成请求。 */
function request(overrides: Partial<ReviewDraftRequest["payload"]> = {}, cookie = "", signal?: AbortSignal): Promise<Response> {
  return POST(new Request("http://localhost/api/generate", {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({
      type: "review_draft",
      requestId,
      payload: {
        cardId, score: 4, itemId: "scallion_noodle",
        tagIds: ["restaurant_portion"], variation: 1, ...overrides,
      },
    }),
  }));
}

/** 模拟 SDK 从模型解析出的结构化文本；产品代码不导入本测试数据。 */
function modelOutput(text: string, usedCustomerNote = false) {
  return { output: { text, sourceTagIds: ["restaurant_portion"], sourceItemId: null, usedCustomerNote } };
}

/** 所有故障都返回错误，响应中不能混入可误认为成功的评价。 */
async function expectError(response: Response, status: number, code?: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body.error).toEqual(expect.any(String));
  if (code) expect(body.code).toBe(code);
  expect(body).not.toHaveProperty("text");
  expect(body).not.toHaveProperty("kind");
}

describe("POST /api/generate", () => {
  it("将完整编辑稿、选项、评分和备注发给模型，原样交付模型正文", async () => {
    const previousDraft = "我编辑了一版，最后这句也是我亲手加的。";
    const customerNote = "这次赶时间，到店前有点担心吃不完一碗，面端上来以后反而觉得分量刚好。";
    const text = "本来怕这么赶会吃不完，到最后碗里倒没剩。这个量挺合我意的。";
    generate.mockResolvedValueOnce(modelOutput(text, true));
    const response = await request({ previousDraft, customerNote, variation: 2 });
    expect(response.status).toBe(200);
    const draft = ReviewDraftResponseSchema.parse(await response.json());
    expect(draft).toMatchObject({ requestId, text, fallback: false, usedCustomerNote: true });
    expect(generate).toHaveBeenCalledTimes(1);
    const { messages, system } = generate.mock.calls[0][0];
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    const materials = JSON.parse(messages[0].content);
    expect(Object.keys(materials).sort()).toEqual(["版次", "换一版", "门店", "评分", "品类", "所选项目", "顾客勾选的体验", "顾客自己说的", "当前编辑稿"].sort());
    expect(materials).toMatchObject({
      评分: 4,
      换一版: true,
      顾客自己说的: customerNote,
      顾客勾选的体验: [{ id: "restaurant_portion", label: "分量正好" }],
      当前编辑稿: previousDraft,
    });
    const skill = readFileSync(join(process.cwd(), "src/server/a1/review-writing/SKILL.md"), "utf8");
    expect(skill.trim()).not.toBe("");
    expect(system).toBe(skill);
    expect(system).not.toContain(customerNote);
    expect(system).not.toContain(previousDraft);
  });

  it("允许不选项目，首次请求不会携带换稿指令所需的旧稿", async () => {
    const text = "这次我记住的是分量。";
    generate.mockResolvedValueOnce(modelOutput(text));
    const response = await request({ itemId: null, tagIds: ["restaurant_service"] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sourceItemId: null, text, fallback: false });
    const materials = JSON.parse(generate.mock.calls[0][0].messages[0].content);
    expect(materials).not.toHaveProperty("当前编辑稿");
    expect(materials).not.toHaveProperty("换一版");
    expect(generate.mock.calls[0][0].system).toBe(readFileSync(join(process.cwd(), "src/server/a1/review-writing/initial.md"), "utf8"));
  });

  it.each([
    { score: 0 }, { score: 6 }, { tagIds: ["hotel_bed_comfort"] }, { itemId: "unknown" },
    { tagIds: [], itemId: null, customerNote: "  " }, { tagIds: [], itemId: null, photoItemName: " " },
    { tagIds: [], itemId: null, photoObservations: [], experienceDetails: [] },
    { photoObservations: [" "] }, { photoObservations: ["字".repeat(121)] },
    { photoObservations: Array.from({ length: 7 }, (_, i) => String(i)) },
    { photoObservations: ["联系方式 １３８ １２３４ ５６７８"] }, { experienceDetails: ["https://example.com"] },
    { experienceDetails: ["字".repeat(201)] }, { experienceDetails: ["一", "二", "三", "四", "五"] },
    { customerNote: "话".repeat(2001) }, { photoItemName: "与门店项目互斥" },
    { photoItemName: "字".repeat(81), itemId: null },
  ])("在模型调用前拒绝无效的业务输入 %o", async (fields) => {
    await expectError(await request(fields), 422);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4, 5])("支持 %i 星无标签无项目原话，保留顾客评价方向", async (score) => {
    const customerNote = "无论评分如何，还是希望改进等位提醒。";
    generate.mockResolvedValueOnce(modelOutput(customerNote, true));
    const response = await request({ itemId: null, tagIds: [], score, customerNote });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: customerNote, sourceItemId: null, sourceTagIds: [] });
    expect(JSON.parse(generate.mock.calls[0][0].messages[0].content)).toMatchObject({
      评分: score, 顾客自己说的: customerNote, 顾客勾选的体验: [],
    });
  });

  it("识别项目仅作顾客确认的文字素材，独立于门店项目", async () => {
    generate.mockResolvedValueOnce(modelOutput("这份果盘感觉不错。", true));
    const response = await request({ itemId: null, tagIds: [], photoItemName: "果盘", customerNote: "感觉不错" });
    expect(response.status).toBe(200);
    expect(JSON.parse(generate.mock.calls[0][0].messages[0].content)).toMatchObject({
      所选项目: null, 顾客确认的照片项目名称: "果盘",
    });
  });

  it.each([
    [{ itemId: "scallion_noodle" }, { 所选项目: { id: "scallion_noodle" } }],
    [{ photoItemName: "彩绘小课" }, { 顾客确认的照片项目名称: "彩绘小课" }],
    [{ photoObservations: ["一排画笔放在窗边"] }, { 照片可见事实: ["一排画笔放在窗边"] }],
    [{ experienceDetails: ["位置有点挤"] }, { 顾客点选的感受: ["位置有点挤"] }],
  ] satisfies [Partial<ReviewDraftRequest["payload"]>, object][])("独立使用一种素材起草 %o", async (fields, expected) => {
    generate.mockResolvedValueOnce(modelOutput("我给这次到店体验四星。"));
    const response = await request({ tagIds: [], itemId: null, ...fields });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const materials = JSON.parse(generate.mock.calls[0][0].messages[0].content);
    expect(materials).toMatchObject(expected);
    if ("experienceDetails" in fields) expect(materials).not.toHaveProperty("顾客勾选的体验");
    else expect(materials.顾客勾选的体验).toEqual([]);
    expect(materials).not.toHaveProperty("顾客自己说的");
    expect(materials.版次).toBe(1);
  });

  it("拒绝超大请求和跨站写入，不调用模型", async () => {
    await expectError(await request({ customerNote: "A".repeat(65536) }), 413);
    const origin = "https://example.com";
    await expectError(await POST(new Request("http://localhost/api/generate", {
      method: "POST", headers: { origin }, body: "{}",
    })), 403);
    expect(generate).not.toHaveBeenCalled();
  });

  it("换稿保留可见事实、顾客点选的回答和当前编辑稿，各素材单独传递", async () => {
    const previousDraft = "窗前有两张桌子。我坐在这里觉得光线很亮。";
    const photoObservations = ["窗前并排放着两张桌子"];
    const experienceDetails = ["光线很亮"];
    generate.mockResolvedValueOnce(modelOutput("靠窗的两张桌子摆在一起，我觉得这边很亮。"));
    const response = await request({
      photoObservations, experienceDetails, previousDraft, variation: 2, score: 1, itemId: null, tagIds: [],
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(generate.mock.calls[0][0].messages[0].content)).toMatchObject({
      评分: 1, 照片可见事实: photoObservations, 顾客点选的感受: experienceDetails, 当前编辑稿: previousDraft,
    });
  });

  it.each([
    { fields: {}, offerChoices: true },
    { fields: { experienceDetails: ["位置有点挤"] }, offerChoices: false },
    { fields: { previousDraft: "靠窗很亮。", experienceDetails: ["位置有点挤"] }, offerChoices: false },
    { fields: { previousDraft: "靠窗很亮。", variation: 2 }, offerChoices: false },
  ])("向模型请求的输出格式只在初次起草时提供候选字段 $fields", async ({ fields, offerChoices }) => {
    generate.mockResolvedValueOnce(modelOutput("我坐的地方挺亮。"));
    expect((await request(fields)).status).toBe(200);
    const { schema } = await generate.mock.calls[0][0].output.responseFormat;
    expect(schema.properties).toHaveProperty("text");
    expect(Object.hasOwn(schema.properties, "suggestions")).toBe(offerChoices);
  });

  it("兼容较长的历史候选，保留完整原文", async () => {
    const paragraph = "带家人来过几次，最喜欢靠窗的那几个位置，光线很好，一起聊天也比较安静，这次刚好又坐到了这里。";
    generate.mockResolvedValueOnce(modelOutput(paragraph));
    expect((await request({ itemId: null, tagIds: [], experienceDetails: [paragraph] })).status).toBe(200);
    const { messages, system } = generate.mock.calls[0][0];
    expect(JSON.parse(messages[0].content)).toMatchObject({ 顾客点选的感受: [paragraph], 评分: 4, 版次: 1 });
    expect(system).toBe(readFileSync(join(process.cwd(), "src/server/a1/review-writing/SKILL.md"), "utf8"));
  });

  it("只确认了一项感受时，合成请求不会带入其他话题", async () => {
    const experienceDetails = ["环境有点拥挤"];
    generate.mockResolvedValueOnce(modelOutput("坐着有点挤。"));
    const response = await request({ itemId: null, tagIds: ["restaurant_service"], experienceDetails });
    expect(response.status).toBe(200);
    const input = JSON.parse(generate.mock.calls[0][0].messages[0].content);
    expect(input.顾客点选的感受).toEqual(experienceDetails);
    expect(input).not.toHaveProperty("顾客勾选的体验");
    expect(input).not.toHaveProperty("门店");
  });

  it("四项感受连同原话一起成稿，不继续提供新的候选", async () => {
    const experienceDetails = ["菜的味道正宗", "店里有点挤", "上菜快", "分量足"];
    const customerNote = "辣得我直喝水。";
    const text = "上菜快，分量也足，味道挺正宗的，辣得我直喝水。就是店里有点挤。";
    const draft = modelOutput(text, true);
    generate.mockResolvedValueOnce({ output: { ...draft.output, suggestions: ["没吃饱", "吃得很饱"] } });
    const response = await request({ itemId: null, tagIds: [], experienceDetails, customerNote });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ kind: "review_draft", text, usedCustomerNote: true });
    expect(result).not.toHaveProperty("suggestions");
    const input = JSON.parse(generate.mock.calls[0][0].messages[0].content);
    expect(input).toMatchObject({ 顾客点选的感受: experienceDetails, 顾客自己说的: customerNote });
    expect(input).not.toHaveProperty("当前编辑稿");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("已有草稿时支持在第一版合入新感受，原样退回旧稿视为未完成合成", async () => {
    const previousDraft = "靠窗那边光线挺好的。";
    const experienceDetails = ["位置有点挤", "店里挺干净"];
    const text = "店里挺干净，靠窗光线也好，就是位置有点挤。";
    const fields = { previousDraft, experienceDetails, variation: 1 };
    generate.mockResolvedValueOnce(modelOutput(previousDraft)).mockResolvedValueOnce(modelOutput(text));
    await expectError(await request(fields), 409, "unchanged_draft");
    const response = await request(fields);
    expect(await response.json()).toMatchObject({ kind: "review_draft", text });
    expect(JSON.parse(generate.mock.calls[1][0].messages[0].content)).toMatchObject({
      顾客点选的感受: experienceDetails, 当前编辑稿: previousDraft,
    });
  });

  it("顾客取消请求后，即便模型迟到也不返回正文", async () => {
    const controller = new AbortController();
    generate.mockImplementationOnce(() => {
      controller.abort();
      return modelOutput("迟到的草稿。");
    });
    await expectError(await request({}, "", controller.signal), 499, "cancelled");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].abortSignal.aborted).toBe(true);
  });

  it("模型可以保留顾客本来就写好的句子", async () => {
    const customerNote = "这个分量我吃着挺合适。";
    generate.mockResolvedValueOnce(modelOutput(customerNote, true));
    const response = await request({ customerNote });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: customerNote, fallback: false });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("只给与当前编辑稿相同的换稿返回未改变错误", async () => {
    const previousDraft = "面端上来一看，这个量对我吃正好。";
    const next = "面端上来一看，这个量对我吃偏多。";
    generate.mockResolvedValueOnce(modelOutput(previousDraft)).mockResolvedValueOnce(modelOutput(next));
    await expectError(await request({ previousDraft, variation: 2 }), 409, "unchanged_draft");
    const response = await request({ previousDraft, variation: 2 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: next });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it.each(["", "   ", "字".repeat(201)])("模型返回不可用正文时拒绝交付", async (text) => {
    generate.mockResolvedValueOnce(modelOutput(text));
    await expectError(await request({ customerNote: "汤有点咸。" }), 502, "invalid_draft");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("SDK 没有得到有效结构化输出时也不回传默认答案", async () => {
    generate.mockRejectedValueOnce(new NoOutputGeneratedError());
    await expectError(await request({ customerNote: "面条我挺喜欢。" }), 502, "invalid_draft");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("供应商报错时不回显顾客原话或错误详情", async () => {
    const customerNote = "坐里面我比较舒服。";
    generate.mockRejectedValueOnce(new Error(customerNote));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await request({ customerNote });
    expect(await response.clone().text()).not.toContain(customerNote);
    await expectError(response, 503, "model_unavailable");
    expect(warn.mock.calls.flat().join(" ")).not.toContain(customerNote);
  });

  it("缺少凭据时不调用模型且没有评价正文", /** 匿名访问不披露配置细节。 */ async (): Promise<void> => {
    vi.stubEnv("ALIBABA_API_KEY", "");
    const result = await request();
    expect(await result.clone().text()).not.toMatch(/ALIBABA|百炼/);
    await expectError(result, 503, "model_not_configured");
    expect(generate).not.toHaveBeenCalled();
  });

  it("只向本店正式账号说明缺失的配置字段", /** 两个会话由真实注册接口绑定不同经营范围。 */ async (): Promise<void> => {
    vi.stubEnv("DEMO_MERCHANT_OWNER", "test");
    vi.stubEnv("ALIBABA_API_KEY", "");
    const headers = new Headers({host:"localhost","x-plaza-local-peer":"1"});
    const first = await register(headers, {username:"owner",displayName:"经营者",password:"test-password"});
    const other = await register(headers, {username:"another",displayName:"其他店",password:"test-password"});
    const managed = await request({}, "plaza_session=" + first.token);
    expect(await managed.json()).toMatchObject({code:"model_not_configured",error:expect.stringContaining("ALIBABA_API_KEY")});
    expect(await (await request({}, "plaza_session=" + other.token)).text()).not.toContain("ALIBABA_API_KEY");
    expect(generate).not.toHaveBeenCalled();
  });

  it("到达服务端截止时间后终止模型调用并返回可重试错误", async () => {
    vi.stubEnv("A1_LLM_TIMEOUT_MS", "1000");
    generate.mockImplementationOnce(({ abortSignal }: { abortSignal: AbortSignal }) =>
      new Promise((_, reject) => abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true })),
    );
    await expectError(await request(), 504, "model_timeout");
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
