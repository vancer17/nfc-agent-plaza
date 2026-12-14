/** 同一浏览器宽度下，侧栏占据的空间可以改变工程的布局和工具面板。 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OccView } from "@/domain/a2/occ";
import { OccEditor } from "./occ-editor";

afterEach(() => vi.unstubAllGlobals());

it("依据工程实际宽度切换属性面板，变宽时释放弹层并保持当前工具", async () => {
  let resize!: (width: number) => void;
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(report: (entries: { contentRect: { width: number } }[]) => void) {
      resize = width => act(() => report([{ contentRect: { width } }]));
    }
    observe = observe;
    disconnect = disconnect;
  });
  const project: OccView = {
    version: 1, fps: 30, totalFrames: 0, canRedo: false, canUndo: false,
    clips: [], captions: [], transitions: [],
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ project })));
  const deviceWidth = window.innerWidth;
  const { unmount } = render(<OccEditor
    record={{ id: "work", kind: "work", name: "午餐剪辑", platform: "douyin", cardId: "CARD",
      shots: [], version: 1, updatedAt: "2026-01-01T00:00:00Z" }}
    cardId="CARD" assets={[]} privateIds={new Set()}
    onAsset={vi.fn()} onExit={vi.fn()} onOpen={vi.fn()} onCopied={vi.fn()} onUpload={vi.fn()}
  />);
  const editor = screen.getByRole("region", { name: "剪辑工作区" });
  const ai = await screen.findByRole("button", { name: "AI 帮我剪" });
  expect(observe).toHaveBeenCalledWith(editor);
  resize(753);
  fireEvent.click(ai);
  expect(editor).toHaveAttribute("data-editor-layout", "compact");
  expect(screen.getByRole("dialog", { name: "剪辑属性" })).toHaveAttribute("aria-modal", "true");
  expect(document.body.style.overflow).toBe("hidden");
  resize(800);
  expect(editor).toHaveAttribute("data-editor-layout", "medium");
  expect(screen.queryByRole("dialog", { name: "剪辑属性" })).toBeNull();
  expect(screen.getByRole("form", { name: "AI 辅助剪辑" })).toBeInTheDocument();
  expect(document.body.style.overflow).toBe("");
  resize(1100);
  expect(editor).toHaveAttribute("data-editor-layout", "wide");
  resize(700);
  expect(ai).toHaveAttribute("aria-pressed", "false");
  expect(window.innerWidth).toBe(deviceWidth);
  unmount();
  expect(disconnect).toHaveBeenCalledOnce();
});
