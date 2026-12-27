/** 经营者只在确认时更新草稿，顾客照片只随生成请求发送。 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NOTE_MAX_LENGTH } from "@/domain/a1/draft-text";
import type { ShopConfig } from "@/domain/shops";
import { ExperienceVision } from "./experience-vision";
import { StoreVision } from "./store-vision";
import { ExperienceFlow } from "@/components/a1/experience-flow";

vi.mock("@/lib/store-visit", () => ({
  noteTaskScreen: vi.fn(), startRating: vi.fn(), recordTapOnce: vi.fn().mockResolvedValue(undefined),
}));

const { showModal, close } = HTMLDialogElement.prototype;
const { createObjectURL, revokeObjectURL } = URL;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  URL.createObjectURL = vi.fn().mockReturnValue("blob:test");
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  cleanup();
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  vi.unstubAllGlobals();
});

const shop: ShopConfig = {
  merchant: { id: "craft", name: "长风", category: "other", categoryLabel: "其他", description: "陶艺体验", address: "私有地址",
    businessHours: "", reviewTargets: [] },
  status: "active", version: 1, enabledApps: ["a1"], a2SamplePack: null, cards: [], photos: [],
  items: [{ id: "paint", name: "彩绘", type: "service", description: "", merchantId: "craft" }],
  facts: [{ id: "old", label: "灯光", dimension: "灯光", itemId: null, enabled: false }],
};

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("可仅通过门店资料提取候选，修改、取消勾选和去重只作用于当前草稿", async () => {
  const onChange = vi.fn();
  render(<StoreVision shop={shop} onChange={onChange} />);
  click("AI 识别生成");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ items: [
    { name: "拉坯", type: "service", description: "亲子体验" },
    { name: "纪念盘", type: "product", description: "" },
  ], dimensions: ["时长"] }));
  click("开始识别");
  await screen.findByLabelText("项目名称 1");
  expect(onChange).not.toHaveBeenCalled();
  const form = vi.mocked(fetch).mock.calls[0][1]?.body as FormData;
  expect(form.get("profile")).not.toContain("私有地址");
  expect(form.has("file")).toBe(false);
  fireEvent.change(screen.getByLabelText("项目名称 1"), { target: { value: "彩 绘" } });
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("已存在");
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("项目名称 1"), { target: { value: "拉坯体验" } });
  fireEvent.click(screen.getByLabelText("添加项目 纪念盘"));
  fireEvent.change(screen.getByLabelText("评价维度 1"), { target: { value: "灯光" } });
  click("应用到草稿");
  expect(screen.getByRole("alert")).toHaveTextContent("已存在");
  fireEvent.change(screen.getByLabelText("评价维度 1"), { target: { value: "指导方式" } });
  click("应用到草稿");
  expect(onChange).toHaveBeenCalledOnce();
  const updated = onChange.mock.calls[0][0] as ShopConfig;
  expect(updated.items).toEqual([shop.items[0], expect.objectContaining({ name: "拉坯体验", merchantId: "craft", type: "service" })]);
  expect(updated.facts).toEqual([shop.facts[0], expect.objectContaining({ label: "指导方式", enabled: true })]);
  expect(shop.items).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("选择现有相册只交给同店接口验证，取消识别时作废未完成的请求", async () => {
  const onChange = vi.fn();
  const withPhoto: ShopConfig = { ...shop, photos: [{ id: "a", caption: "体验区", category: "facility", itemId: null,
    visible: false, cover: false, takenOn: "", uploadedAt: new Date().toISOString() }] };
  render(<StoreVision shop={withPhoto} onChange={onChange} />);
  click("AI 识别生成");
  click("门店相册");
  expect(screen.getByRole("button", { name: "开始识别" })).toBeDisabled();
  click("选择照片 1 体验区");
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));
  click("开始识别");
  const [path, options] = vi.mocked(fetch).mock.calls[0];
  expect(path).toBe("/api/merchant/shops/craft/vision");
  expect((options?.body as FormData).get("photoId")).toBe("a");
  click("取消识别");
  expect(options?.signal?.aborted).toBe(true);
  click("取消");
  expect(onChange).not.toHaveBeenCalled();
});

it("门店识别保留独立上传按钮、文件名和移除操作", () => {
  render(<StoreVision shop={shop} onChange={vi.fn()} />);
  click("AI 识别生成");
  const album = screen.getByLabelText("选择识别图片");
  const choose = vi.spyOn(album, "click");
  click("上传图片");
  expect(choose).toHaveBeenCalledOnce();
  const file = new File(["raw"], "门店项目.png", { type: "image/png" });
  fireEvent.change(album, { target: { files: [file] } });
  expect(screen.getByText(file.name)).toBeVisible();
  expect(screen.getByRole("button", { name: "上传图片" })).toBeEnabled();
  click("移除识别图片");
  expect(screen.queryByText(file.name)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

function addPhoto(): void {
  const card = { merchantId: "craft", pointId: "door", pointLabel: "入口", pointType: "entrance" as const, cardId: "ABC123" };
  render(<ExperienceFlow customer card={card} shop={{ ...shop, cards: [card] }} />);
  click("2 星");
  const file = new File(["raw"], "personal.png", { type: "image/png" });
  fireEvent.change(screen.getByLabelText("选择识别图片"), { target: { files: [file] } });
}

function mockCanvas(): void {
  vi.stubGlobal("Image", class {
    naturalWidth = 1800;
    naturalHeight = 1200;
    decode = vi.fn().mockResolvedValue(undefined);
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: vi.fn(), drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => {
    callback(new Blob(["clean"], { type: "image/jpeg" }));
  });
}

it("顾客直接拍照或打开相册，图片用途按需查看，取消不上传", () => {
  const card = { merchantId: "craft", pointId: "door", pointLabel: "入口", pointType: "entrance" as const, cardId: "ABC123" };
  render(<ExperienceFlow customer card={card} shop={{ ...shop, cards: [card] }} />);
  const privacy = screen.getByText(/不保存到门店相册/);
  expect(privacy).not.toBeVisible();
  fireEvent.click(screen.getByLabelText("图片用途"));
  expect(privacy).toBeVisible();
  expect(screen.queryByRole("button", { name: "添加照片" })).toBeNull();
  expect(screen.getByLabelText("拍摄识别图片")).toHaveAttribute("capture", "environment");
  const album = vi.spyOn(screen.getByLabelText("选择识别图片"), "click");
  const capture = vi.spyOn(screen.getByLabelText("拍摄识别图片"), "click");
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
  click("拍照");
  expect(capture).toHaveBeenCalledOnce();
  expect(album).not.toHaveBeenCalled();
  click("从相册选择");
  expect(album).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("电脑拍照受限时可直接切换至已有照片，禁用时不接受选图", async () => {
  const change = vi.fn();
  const { rerender } = render(<ExperienceVision count={0} onChange={change} />);
  const album = vi.spyOn(screen.getByLabelText("选择识别图片"), "click");
  click("拍照");
  expect(screen.getByRole("dialog", { name: "拍摄门店现场" })).toBeVisible();
  expect(await screen.findByRole("alert")).toHaveTextContent("无法调用电脑摄像头");
  click("选择已有照片");
  expect(album).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<ExperienceVision count={0} onChange={change} disabled />);
  expect(screen.getByRole("button", { name: "拍照" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "从相册选择" })).toBeDisabled();
  expect(change).not.toHaveBeenCalled();
});

it("拍照和相册共用大小校验，清空文件控件后可再次选择同一文件", () => {
  const change = vi.fn();
  render(<ExperienceVision count={0} onChange={change} />);
  const capture = screen.getByLabelText("拍摄识别图片");
  const image = new File(["raw"], "camera.jpg", { type: "image/jpeg" });
  const large = new File(["raw"], "large.jpg", { type: "image/jpeg" });
  Object.defineProperty(large, "size", { value: 25 * 1024 * 1024 + 1 });
  fireEvent.change(capture, { target: { files: [large] } });
  expect(change).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("25 MiB");
  for (const input of [capture, screen.getByLabelText("选择识别图片")]) {
    fireEvent.change(input, { target: { files: [image] } });
    expect(input).toHaveValue("");
    expect(change).toHaveBeenLastCalledWith(image);
  }
  expect(change).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("更换取消或校验失败保留原图，成功替换和移除均保留顾客文字及字数", () => {
  addPhoto();
  const note = screen.getByRole("textbox", { name: "补充感受" });
  const album = screen.getByLabelText("选择识别图片");
  const input = "不错👍🏻";
  fireEvent.change(note, { target: { value: input } });
  expect(screen.getByText(`3/${NOTE_MAX_LENGTH}`)).toBeVisible();
  expect(screen.getByAltText("已选照片")).toBeVisible();
  expect(screen.queryByRole("button", { name: "从相册选择" })).toBeNull();
  click("更换照片");
  expect(screen.getByRole("button", { name: "从相册选择" })).toBeVisible();
  fireEvent.change(album, { target: { files: [] } });
  const invalid = new File(["bad"], "bad.gif", { type: "image/gif" });
  fireEvent.change(album, { target: { files: [invalid] } });
  expect(screen.getByRole("alert")).toHaveTextContent("25 MiB");
  click("取消更换");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(note).toHaveValue(input);
  click("更换照片");
  const valid = new File(["raw"], "local.webp", { type: "image/webp" });
  fireEvent.change(album, { target: { files: [valid] } });
  expect(URL.createObjectURL).toHaveBeenLastCalledWith(valid);
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  expect(screen.queryByText("local.webp")).toBeNull();
  expect(screen.getByRole("button", { name: "更换照片" })).toHaveAttribute("aria-expanded", "false");
  click("移除图片");
  expect(screen.queryByAltText("已选照片")).toBeNull();
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "从相册选择" })).toBeEnabled();
  expect(note).toHaveValue(input);
  expect(screen.getByText(`3/${NOTE_MAX_LENGTH}`)).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it("仅照片可直接成稿，补充感受后请求合成，删图清除候选与先前结果", async () => {
  mockCanvas();
  addPhoto();
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "识别图片" })).toBeNull();
  expect(screen.queryByText("personal.png")).toBeNull();
  expect(screen.getByLabelText("图片用途")).toBeVisible();
  vi.mocked(fetch).mockImplementationOnce(async (_url, init) => Response.json({
    requestId: JSON.parse(String((init?.body as FormData).get("request"))).requestId,
    kind: "review_draft", text: "我拍了一只彩绘盘。",
    sourceItemId: null, sourceTagIds: [], style: "natural", fallback: false,
    suggestions: ["上手很快", "有点难"],
  }));
  click("AI 帮我写评价");
  const editor = await screen.findByLabelText("可编辑评价草稿");
  expect(fetch).toHaveBeenCalledOnce();
  const [path, options] = vi.mocked(fetch).mock.calls[0];
  expect(path).toBe("/api/generate");
  const form = options?.body as FormData;
  const processed = form.get("file") as File;
  expect(processed.name).toBe("photo.jpg");
  expect(processed.type).toBe("image/jpeg");
  expect(processed.size).toBe(5);
  const { payload } = JSON.parse(String(form.get("request")));
  expect(payload).toMatchObject({ score: 2, itemId: null, tagIds: [] });
  expect(payload).not.toHaveProperty("photoObservations");
  expect(payload).not.toHaveProperty("customerNote");
  expect(payload).not.toHaveProperty("experienceDetails");
  click("有点难");
  expect(editor).toHaveValue("我拍了一只彩绘盘。");
  expect(fetch).toHaveBeenCalledOnce();
  click("取消补充");
  expect(screen.getByRole("button", { name: "有点难" })).toHaveAttribute("aria-pressed", "false");
  click("有点难");
  vi.mocked(fetch).mockImplementationOnce(async (_url, init) => Response.json({
    requestId: JSON.parse(String((init?.body as FormData).get("request"))).requestId,
    kind: "review_draft", text: "这次拍的彩绘盘，做起来有点难。",
    sourceItemId: null, sourceTagIds: [], style: "natural", fallback: false,
  }));
  click("融入评价（1）");
  await waitFor(() => expect(editor).toHaveValue("这次拍的彩绘盘，做起来有点难。"));
  const merge = vi.mocked(fetch).mock.calls[1][1]?.body as FormData;
  expect(JSON.parse(String(merge.get("request"))).payload).toMatchObject({
    previousDraft: "我拍了一只彩绘盘。", experienceDetails: ["有点难"], variation: 1,
  });
  expect(screen.queryByRole("button", { name: "上手很快" })).toBeNull();
  expect(screen.getByRole("button", { name: "复制评价" })).toBeEnabled();
  expect(fetch).toHaveBeenCalledTimes(2);
  click("修改素材");
  expect(screen.getByLabelText("补充感受")).toHaveValue("");
  click("移除图片");
  expect(screen.queryByRole("button", { name: "有点难" })).toBeNull();
  expect(screen.getByRole("button", { name: "AI 帮我写评价" })).toBeDisabled();
  expect(URL.revokeObjectURL).toHaveBeenCalled();
});

it("取消后不处理迟到的图片生成响应，也不重复提交", async () => {
  mockCanvas();
  addPhoto();
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise);
  click("AI 帮我写评价");
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  click("取消生成");
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  click("移除图片");
  pending.resolve(Response.json({ kind: "review_suggestions", suggestions: ["上一张图"] }));
  await pending.promise;
  expect(fetch).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("本地无法解码时允许移除并继续填写，不上传原图", async () => {
  vi.stubGlobal("Image", class { decode = vi.fn().mockRejectedValue(new Error("bad")); });
  addPhoto();
  click("AI 帮我写评价");
  expect(await screen.findByRole("alert")).toHaveTextContent("无法处理");
  click("移除图片");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
