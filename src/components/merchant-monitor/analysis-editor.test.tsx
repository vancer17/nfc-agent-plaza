/** 标定只保存归一化规则。模拟浏览器缺失的静帧像素和原生对话框，驱动真实取点与配置读写。 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  fireEvent.change(screen.getByLabelText("检测频率"), { target: { value: "3" } });
  const image = screen.getByLabelText("标定画面");
  expect(capture).toHaveBeenCalledWith(video, 0, 0);
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 10, 640, 360));
  /** 在 CSS 缩放后的静帧内点击归一化位置。 */
  function point(x: number, y: number): void {
    fireEvent.click(image, { clientX: 20 + x * 640, clientY: 10 + y * 360 });
  }
  click("画门线");
  point(.25, .5);
  point(.75, .5);
  click("对调内外");
  click("画门内");
  point(.25, .75);
  point(.75, .75);
  point(.5, 1);
  click("完成绘制");
  click("画区域");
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
    cameraId: "door", sourceId: "a", quality: "sub", revision: 0, fps: 3, enabled: true,
    door: { line: [[.25, .5], [.75, .5]], inside: [[.25, .75], [.75, .75], [.5, 1]] },
    zones: [{ label: "收银", polygon: [[0, 0], [.5, 0], [.25, .5]] }],
  });
});
