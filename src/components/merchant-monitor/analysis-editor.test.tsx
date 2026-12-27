/** 标定只保存归一化规则。模拟浏览器缺失的静帧像素和原生对话框，驱动真实取点与配置读写。 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { analysisConfigSchema } from "@/domain/monitor-analytics";
import { AnalysisEditor } from "./analysis-editor";

const dialog = HTMLDialogElement.prototype, canvas = HTMLCanvasElement.prototype;
const { showModal, close } = dialog;
const { getContext } = canvas;
const capture = vi.fn();

beforeEach(/** jsdom 没有实际解码和图层像素。 */ () => {
  dialog.showModal = /** 按浏览器语义标记为打开。 */ function () { this.open = true; };
  dialog.close = /** 按浏览器语义关闭。 */ function () { this.open = false; };
  Object.assign(canvas, { getContext: /** 提供静帧绘制能力。 */ () => ({ drawImage: capture }) });
});
afterEach(/** 复原浏览器接口，防止其他用例复用静帧。 */ () => {
  cleanup();
  Object.assign(dialog, { showModal, close });
  Object.assign(canvas, { getContext });
  capture.mockReset();
  vi.unstubAllGlobals();
});

/** 采用与操作员相同的控件名称驱动对话框。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("重新绘制时保留机位顺序和已有区域标识，删除后新增不重名", async () => {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    readyState: { value: 3 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 },
  });
  const camera = { id: "side", name: "摄像头 02", sourceId: "a", group: "", enabled: true };
  const rule = {
    cameraId: camera.id, sourceId: camera.sourceId, enabled: true, revision: 3, quality: "main", fps: 3,
    zones: [
      { key: "first", label: "区域 1", polygon: [[0, 0], [.2, 0], [.2, .2]] },
      { key: "second", label: "区域 2", polygon: [[.5, .5], [.9, .5], [.9, .9]] },
    ],
  };
  const other = { ...rule, cameraId: "other", sourceId: "b" };
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: 3, cameras: [rule, other] }))
    .mockResolvedValueOnce(Response.json({ version: 4, cameras: [rule] }));
  vi.stubGlobal("fetch", request);
  render(<AnalysisEditor shopId="shop" camera={camera} video={video} quality="main" hasSub={false} onClose={vi.fn()} />);
  const image = await screen.findByLabelText("标定画面");
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
  await waitFor(() => expect(screen.getByLabelText("重画区域 1")).toBeEnabled());
  click("重画区域 1");
  expect(screen.getByText(/重新累计/)).toBeVisible();
  fireEvent.click(image, { clientX: 10, clientY: 10 });
  click("取消绘制");
  expect(screen.getByText("保存设置")).toBeDisabled();
  click("删除区域 1");
  click("添加区域");
  for (const [clientX, clientY] of [[10, 10], [100, 20], [100, 90]]) fireEvent.click(image, { clientX, clientY });
  click("完成绘制");
  click("保存设置");
  const [savedRule, untouched] = analysisConfigSchema.parse(JSON.parse(String(request.mock.calls[1][1]?.body))).cameras;
  expect(untouched).toEqual(other);
  expect(savedRule).toMatchObject({ quality: "main", fps: 3 });
  expect(savedRule.zones[0]).toEqual(rule.zones[1]);
  expect(savedRule.zones[1].label).toBe("区域 1");
  expect(savedRule.zones[1].key).not.toBe("first");
});

it("新规则画线、对调、手绘门内、命名区域、撤销，并发冲突保留草稿和其他机位", /** 冲突不得静默覆盖。 */ async () => {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    readyState: { value: 3 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 },
  });
  const camera = { id: "door", name: "前门", sourceId: "a", group: "大堂", enabled: true };
  const other = { cameraId: "c", sourceId: "b", revision: 1, quality: "main", enabled: true, fps: 5, zones: [] };
  const fetchConfig = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: 4, cameras: [other] }))
    .mockResolvedValueOnce(Response.json({ error: "冲突" }, { status: 409 }));
  vi.stubGlobal("fetch", fetchConfig);
  const onClose = vi.fn();
  render(<AnalysisEditor shopId="shop" camera={camera} video={video} quality="sub" hasSub onClose={onClose} />);
  fireEvent.click(await screen.findByLabelText("启用客流分析"));
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  const image = screen.getByLabelText("标定画面");
  expect(capture).toHaveBeenCalledWith(video, 0, 0);
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 10, 640, 360));
  /** 在 CSS 缩放后的静帧内点击归一化位置。 */
  function point(x: number, y: number): void {
    fireEvent.click(image, { clientX: 20 + x * 640, clientY: 10 + y * 360 });
  }
  click("设置出入口");
  point(.25, .5);
  point(.75, .5);
  click("反转方向");
  expect(screen.queryByText("绘制门内")).not.toBeInTheDocument();
  click("调整范围");
  click("绘制门内");
  point(.25, .75);
  point(.75, .75);
  point(.5, 1);
  click("完成绘制");
  click("添加区域");
  point(0, 0);
  point(.5, 0);
  point(.75, .5);
  click("撤销点");
  expect(screen.getByRole("button", { name: "保存设置" })).toBeDisabled();
  point(.25, .5);
  click("完成绘制");
  fireEvent.change(screen.getByLabelText("区域 1 名称"), { target: { value: "收银" } });
  click("保存设置");
  expect(await screen.findByRole("alert")).toHaveTextContent("已变更");
  expect(screen.getByLabelText("区域 1 名称")).toHaveValue("收银");
  expect(onClose).not.toHaveBeenCalled();
  const [path, options] = fetchConfig.mock.calls[1];
  expect(path).toBe("/api/merchant/shops/shop/monitor/analytics/config");
  expect(options?.method).toBe("PUT");
  const saved = analysisConfigSchema.parse(JSON.parse(String(options?.body)));
  expect(saved.version).toBe(4);
  expect(saved.cameras[0]).toEqual(other);
  expect(saved.cameras[1]).toMatchObject({
    cameraId: "door", sourceId: "a", quality: "sub", revision: 0, fps: 5, enabled: true,
    door: { line: [[.25, .5], [.75, .5]], inside: [[.25, .75], [.75, .75], [.5, 1]] },
    zones: [{ label: "收银", polygon: [[0, 0], [.5, 0], [.25, .5]] }],
  });
});


it("切回原分析画面时保留名称草稿，首帧到达前不可跨画幅绘制", async () => {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    readyState: { value: 3 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 },
  });
  const camera = { id: "a", sourceId: "s", name: "店门", group: "", enabled: true };
  const rule = {
    cameraId: "a", sourceId: "s", quality: "sub", revision: 1, enabled: true, fps: 3,
    zones: [{ key: "z", label: "区域 1", polygon: [[0, 0], [1, 0], [0, 1]] }],
  };
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ version: 1, cameras: [rule] }));
  vi.stubGlobal("fetch", request);
  const props = { camera, video, shopId: "shop", hasSub: true, onMatchPreview: vi.fn(), onClose: vi.fn() };
  const view = render(<AnalysisEditor {...props} quality="main" />);
  fireEvent.change(await screen.findByLabelText("区域 1 名称"), { target: { value: "新区域" } });
  expect(screen.queryByText(/重新累计/)).not.toBeInTheDocument();
  expect(screen.getByText("添加区域")).toBeDisabled();
  click("切换到分析画面");
  expect(props.onMatchPreview).toHaveBeenCalledWith("sub");
  view.rerender(<AnalysisEditor {...props} quality="sub" />);
  expect(capture).not.toHaveBeenCalled();
  expect(screen.getByText("添加区域")).toBeDisabled();
  fireEvent.loadedData(video);
  expect(capture).toHaveBeenCalledOnce();
  expect(screen.getByText("添加区域")).toBeEnabled();
  expect(screen.getByLabelText("区域 1 名称")).toHaveValue("新区域");
  expect(request).toHaveBeenCalledOnce();
  const image = screen.getByLabelText("标定画面");
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
  click("重画新区域");
  for (const [clientX, clientY] of [[0, 0], [320, 0], [0, 180]]) fireEvent.click(image, { clientX, clientY });
  click("完成绘制");
  expect(screen.getByText(/重新累计/)).toBeVisible();
  request.mockResolvedValueOnce(Response.json({ version: 2, cameras: [rule] }));
  click("保存设置");
  await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
  const updated = analysisConfigSchema.parse(JSON.parse(String(request.mock.calls[1][1]?.body))).cameras[0];
  expect(updated).toEqual({ ...rule, zones: [{ key: "z", label: "新区域", polygon: [[0, 0], [.5, 0], [0, .5]] }] });
});
