/** 浏览器事件流订阅边界。覆盖乱序握手、换页、撤销授权和隐藏窗口后的清理。 */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AnalysisRule } from "@/domain/monitor-analytics";
import { AnalysisFeed, useAnalysisFeed, type AnalysisUpdate } from "./analysis-feed";

/** 仅替代浏览器长连接传输。真实事件解析、规则匹配和订阅清理由组件完成。 */
class Stream extends EventTarget {
  static opened: Stream[] = [];
  onmessage?: (data: MessageEvent<string>) => void;
  close = vi.fn();

  /** 收集浏览器实际发起的 URL。 */
  constructor(readonly path: string) {
    super();
    Stream.opened.push(this);
  }
  /** 发送具名事件或标准快照。 */
  send(kind: string, body: unknown): void {
    const event = new MessageEvent(kind, { data: JSON.stringify(body) });
    if (kind === "message") this.onmessage?.(event);
    else this.dispatchEvent(event);
  }
}

afterEach(/** 释放事件源及文档监听器。 */ () => {
  cleanup();
  vi.unstubAllGlobals();
  Stream.opened = [];
});

it("详情只消费选中机位的已显示结果，不替换播放器的原订阅或保留过期人数", () => {
  const feed = new AnalysisFeed();
  const player = vi.fn(), details = vi.fn();
  const active: AnalysisRule = { cameraId: "a", sourceId: "s", revision: 1, enabled: true, fps: 5, quality: "main", zones: [] };
  const summary = { current: 2, entries: 0, exits: 0, zones: [] };
  feed.subscribe("a", player);
  feed.present("a", active, summary);
  const stop = feed.watch("a", details);
  expect(feed.presented("a")?.summary).toBe(summary);
  feed.present("b", { ...active, cameraId: "b" }, { ...summary, current: 3 });
  feed.present("a", active, summary);
  expect(details).not.toHaveBeenCalled();
  feed.present("a", active, summary, true);
  expect(details).toHaveBeenCalledOnce();
  feed.present("a");
  expect(feed.presented("a")).toBeUndefined();
  expect(details).toHaveBeenCalledTimes(2);
  stop();
  feed.present("a", active, summary);
  expect(details).toHaveBeenCalledTimes(2);
  feed.configure({ version: 1, cameras: [active] });
  expect(player).toHaveBeenLastCalledWith({ rule: active });
});

it("可见机位只用一条流，停用、隐藏及旧连接迟到包都不能恢复旧框", /** 以真实 hook 驱动连接。 */ () => {
  vi.stubGlobal("EventSource", Stream);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const onLocked = vi.fn();
  const wall = renderHook(/** 模拟视频墙的订阅参数。 */ (ids: string[]) => useAnalysisFeed("shop", ids, onLocked),
    { initialProps: ["two", "one"] });
  const listener = vi.fn<(update: AnalysisUpdate) => void>();
  wall.result.current.subscribe("one", listener);
  wall.rerender(["one", "two"]);
  expect(Stream.opened).toHaveLength(1);
  const first = Stream.opened[0];
  expect(first.path).toBe("/api/merchant/shops/shop/monitor/analytics/stream?cameraIds=one,two&states=1&occupancy=1&indicators=1");
  const binding = { cameraId: "one", sourceId: "front", quality: "main", revision: 2 };
  const rule = { ...binding, enabled: true, fps: 5, zones: [] };
  const config = { version: 3, cameras: [rule] };
  const item = { ...binding, streamEpoch: "x", seq: 7, rtpTimestamp: 0, ageMs: 0, status: "ok", boxes: [] };
  first.send("message", { items: [item] });
  expect(listener.mock.lastCall?.[0].item).toBeUndefined();
  first.send("config", config);
  first.send("config", { version: 1, cameras: [] });
  first.send("message", { items: [item] });
  expect(listener.mock.lastCall?.[0].item).toEqual(item);
  for (const mismatch of [{ sourceId: "back" }, { revision: 1 }, { quality: "sub" }, { boxes: "bad" }]) {
    first.send("message", { items: [{ ...item, ...mismatch }] });
    expect(listener.mock.lastCall?.[0].error).toBeTruthy();
  }
  first.send("config", { version: 3, cameras: [] });
  expect(listener.mock.lastCall?.[0].rule).toBeUndefined();
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(first.close).toHaveBeenCalledOnce();
  listener.mockClear();
  first.send("config", config);
  first.send("message", { items: [item] });
  expect(listener).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(Stream.opened).toHaveLength(2);
  wall.rerender(["one"]);
  expect(Stream.opened[1].close).toHaveBeenCalledOnce();
  const last = Stream.opened[2];
  last.send("revoked", { status: 401 });
  expect(onLocked).toHaveBeenCalledWith(401);
  expect(last.close).toHaveBeenCalledOnce();
  document.dispatchEvent(new Event("visibilitychange"));
  wall.rerender([]);
  expect(Stream.opened).toHaveLength(3);
});

it("混合墙只创建一个订阅，同名机位的版本、快照和故障逐店隔离", () => {
  vi.stubGlobal("EventSource", Stream);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const wall = renderHook((ids: string[]) => useAnalysisFeed(undefined, ids),
    { initialProps: ["b:cam", "a:cam"] });
  const storeA = vi.fn<(update: AnalysisUpdate) => void>(), storeB = vi.fn<(update: AnalysisUpdate) => void>();
  wall.result.current.subscribe("a:cam", storeA);
  wall.result.current.subscribe("b:cam", storeB);
  const source = Stream.opened[0];
  expect(source.path).toBe("/api/merchant/monitor/analytics/stream?cameraIds=a:cam,b:cam&states=1&occupancy=1&indicators=1");
  const binding = { cameraId: "cam", sourceId: "source", quality: "main", revision: 1 };
  const rule = { ...binding, enabled: true, fps: 5, zones: [] };
  for (const [shopId, version] of [["a", 17], ["b", 1]]) {
    source.send("config", { shopId, payload: { version, cameras: [rule] } });
  }
  const item = { ...binding, streamEpoch: "x", seq: 7, rtpTimestamp: 0, ageMs: 0, status: "ok", boxes: [] };
  source.send("message", { shopId: "b", payload: { items: [item] } });
  expect(storeA.mock.lastCall?.[0].item).toBeUndefined();
  expect(storeB.mock.lastCall?.[0].item).toEqual(item);
  storeB.mockClear();
  source.send("message", { shopId: "a", payload: { items: [{ ...item, seq: 8 }] } });
  expect(storeA.mock.lastCall?.[0].item?.seq).toBe(8);
  source.send("message", { shopId: "a", payload: { items: ["bad"] } });
  expect(storeA.mock.lastCall?.[0].error).toBeTruthy();
  source.send("unavailable", { shopId: "a" });
  expect(storeA.mock.lastCall?.[0].rule).toBeUndefined();
  expect(storeB).not.toHaveBeenCalled();
  wall.rerender(["a:cam", "b:cam"]);
  expect(Stream.opened).toHaveLength(1);
  wall.rerender(["b:cam"]);
  expect(Stream.opened).toHaveLength(2);
  expect(source.close).toHaveBeenCalledOnce();
});
