/** 设备编辑的本地草稿与提交边界。jsdom 不提供原生模态框的开关方法。 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MonitorConfig, MonitorSource } from "@/domain/monitor";
import { DeviceManager } from "./device-manager";

const original = HTMLDialogElement.prototype;
const { showModal, close } = original;
beforeEach(() => {
  original.showModal = function () { this.open = true; };
  original.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup();
  Object.assign(original, { showModal, close });
});

const sources: MonitorSource[] = [
  { id: "front", label: "入口", hasSub: false },
  { id: "aisle", label: "通道", hasSub: true },
];
const empty: MonitorConfig = { version: 0, layout: 4, order: [], cameras: [] };
const saved: MonitorConfig = {
  version: 7, layout: 6, order: ["b", "a"],
  cameras: [
    { id: "a", sourceId: "front", enabled: true, name: "东门", group: "一层" },
    { id: "b", sourceId: "aisle", enabled: false, name: "走廊", group: "二层" },
  ],
};

/** 通过可访问名称操作弹窗，验证键盘与触屏共用的控件。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("只列出本店尚未使用的来源，首次批量保存按机位数量选择分屏", async () => {
  const onSave = vi.fn<(config: MonitorConfig) => Promise<boolean>>().mockResolvedValue(true);
  const onClose = vi.fn();
  render(<DeviceManager config={empty} sources={sources} onSave={onSave} onClose={onClose} />);
  const picker = screen.getByRole("combobox", { name: "视频源" });
  fireEvent.change(picker, { target: { value: "aisle" } });
  click("添加机位");
  expect(picker).toHaveValue("front");
  expect(screen.queryByRole("option", { name: "通道" })).not.toBeInTheDocument();
  click("添加机位");
  expect(screen.getByRole("button", { name: "添加机位" })).toBeDisabled();
  expect(onSave).not.toHaveBeenCalled();
  click("保存设备");
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  const config = onSave.mock.calls[0][0];
  expect(config.cameras.map(camera => camera.sourceId)).toEqual(["aisle", "front"]);
  expect(config.order).toEqual(config.cameras.map(camera => camera.id));
  expect(config.layout).toBe(2);
});

it("改名、分组与切换启停保留原分屏、机位 ID 和自定义顺序", async () => {
  const onSave = vi.fn().mockResolvedValue(true);
  const onClose = vi.fn();
  render(<DeviceManager config={saved} sources={sources} onSave={onSave} onClose={onClose} />);
  fireEvent.change(screen.getByDisplayValue("走廊"), { target: { value: " 北走廊 " } });
  fireEvent.change(screen.getByDisplayValue("二层"), { target: { value: "大厅" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "启用机位 1" }));
  click("保存设备");
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onSave).toHaveBeenCalledWith({
    ...saved,
    cameras: [{ ...saved.cameras[1], enabled: true, name: "北走廊", group: "大厅" }, saved.cameras[0]],
  });
});

it("来源已撤销时禁止重启，解绑要求确认并仅在保存后提交", async () => {
  const onSave = vi.fn().mockResolvedValue(true);
  const onClose = vi.fn();
  render(<DeviceManager config={saved} sources={[]} onSave={onSave} onClose={onClose} />);
  expect(screen.getByText("npm run monitor:setup")).toBeVisible();
  expect(screen.getByRole("checkbox", { name: "启用机位 1" })).toBeDisabled();
  click("解绑机位 1");
  click("取消解绑");
  expect(screen.getByDisplayValue("走廊")).toBeVisible();
  click("解绑机位 1");
  click("确认解绑");
  expect(onSave).not.toHaveBeenCalled();
  click("保存设备");
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onSave).toHaveBeenCalledWith({ ...saved, cameras: [saved.cameras[0]], order: ["a"] });
});

it("拒绝空白或视频地址作为名称，保存冲突时保留草稿和原始版本", async () => {
  const onSave = vi.fn().mockRejectedValue(new Error("监控配置已更新，请重新载入后再保存。"));
  const onClose = vi.fn();
  const view = render(<DeviceManager config={saved} sources={sources} onSave={onSave} onClose={onClose} />);
  const input = screen.getByDisplayValue("东门");
  for (const value of ["  ", "rtsp://example.invalid/stream"]) {
    fireEvent.change(input, { target: { value } });
    click("保存设备");
    expect(screen.getByRole("alert")).toHaveTextContent("机位名称");
    expect(onSave).not.toHaveBeenCalled();
  }
  fireEvent.change(input, { target: { value: "东侧门" } });
  view.rerender(<DeviceManager config={{ ...saved, version: 8 }} sources={sources} onSave={onSave} onClose={onClose} />);
  click("保存设备");
  expect(await screen.findByRole("alert")).toHaveTextContent("重新载入");
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ version: 7 }));
  expect(onClose).not.toHaveBeenCalled();
  expect(input).toHaveValue("东侧门");
});
