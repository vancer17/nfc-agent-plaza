/** 门店互联的工作台状态同步。模拟本机 HTTP 回执，核对门店管理页内的设置与状态。 */
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noticeVersion, type ServiceStatus } from "@/domain/federation";
import { ServiceProvider, useLocalService } from "./navigation-sync";
import { ServiceManagement } from "./service-management";

/** 构造本机已确认的启停结果，版本过期时保留原确认记录。 */
function status(enabled: boolean, revision: number, version = noticeVersion): ServiceStatus {
  return {
    enabled, revision, acceptedVersion: enabled ? version : null, acceptedAt: enabled ? 42 : null,
    node: null, problem: null,
  };
}

/** 沿用浏览器实际的状态解析和错误处理。 */
function reply(data: ServiceStatus): Response {
  return Response.json({ data, serverTime: 100, expiresAt: 900000 });
}

/** 只挂载共享标签内的设置区，不触发业务目录请求。 */
function openSettings(): void {
  render(<ServiceProvider><ServiceManagement /></ServiceProvider>);
}

/** 推进轮询时钟，等待 HTTP 回执和 React 渲染完成。 */
async function step(ms = 0): Promise<void> {
  await act(/** 统一提交这段时间内发生的状态变化。 */ async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(/** 独立终端之间无法通过浏览器通道获知启停。 */ (): void => {
  vi.useFakeTimers();
  vi.stubGlobal("BroadcastChannel", undefined);
});

afterEach(/** 恢复浏览器能力和真实时钟。 */ (): void => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("无广播时每 30 秒同步其他终端的启停，后台暂停，回到前台立即复核",
  /** 页内复用一份状态，启停无须重新挂载门店管理。 */
  async (): Promise<void> => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(status(true, 1)))
      .mockResolvedValueOnce(reply(status(false, 2))).mockResolvedValueOnce(reply(status(true, 3)));
    vi.stubGlobal("fetch", request);
    openSettings();
    await step(29999);
    expect(request).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "本机互联设置" })).toBeVisible();
    await step(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "启用本机互联" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "本机互联设置" })).toBeNull();

    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await step(61000);
    expect(request).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    await step();
    expect(request).toHaveBeenCalledTimes(3);
    expect(screen.getByText("已启用")).toBeVisible();
    expect(screen.getByRole("button", { name: "本机互联设置" })).toBeEnabled();
    for (const [url, options] of request.mock.calls) {
      expect(url).toBe("/api/federation");
      expect(options?.body).toBe(JSON.stringify({ op: "status" }));
    }
  },
);

it.each([true, false])("启停回执为 %s 时，迟到的旧状态无法覆盖回执",
  /** 即使浏览器在取消请求后仍交付旧响应，也只能保留新版本。 */
  async (enabled: boolean): Promise<void> => {
    const previous = Promise.withResolvers<Response>();
    const request = vi.fn<typeof fetch>().mockReturnValueOnce(previous.promise);
    vi.stubGlobal("fetch", request);
    const { result } = renderHook(useLocalService, { wrapper: ServiceProvider });
    const current = status(enabled, 2);
    act(/** 启停请求先于首轮状态查询完成。 */ (): void => result.current?.commit(current));
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    previous.resolve(reply(status(!enabled, 1)));
    await step();
    expect(result.current?.status).toEqual(current);
    expect(result.current?.error).toBe("");
  },
);

it("旧版风险告知不显示互联入口，仍可关闭服务",
  /** 即使已有启用记录，本机设置也要核对当前版本。 */
  async (): Promise<void> => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(reply(status(true, 4, "1"))));
    openSettings();
    await step();
    expect(screen.getByText(/旧版确认已失效/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "本机互联设置" }));
    expect(screen.getByRole("button", { name: "关闭本机互联" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "启用本机互联" })).toBeNull();
  },
);

it("轮询失败时同时撤下入口和禁用开关，手动复核成功后恢复",
  /** 本机暂时不可达时不能继续沿用旧授权，也不能将其误报为已停用。 */
  async (): Promise<void> => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(status(true, 1)))
      .mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(reply(status(true, 1)));
    vi.stubGlobal("fetch", request);
    openSettings();
    await step();
    expect(screen.getByText("已启用")).toBeVisible();
    await step(30000);
    expect(screen.getByText("无法核实")).toBeVisible();
    expect(screen.queryByRole("button", { name: "本机互联设置" })).toBeNull();
    expect(screen.queryByRole("button", { name: "启用本机互联" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await step();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "本机互联设置" })).toBeEnabled();
  },
);
