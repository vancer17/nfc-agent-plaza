/**
 * A1 场景事件来源回归测试。
 * 按同一张卡交错打开顾客和演示流程，验证两个入口分别计数。
 */
import { afterEach, expect, it, vi } from "vitest";
import { A1_SCENARIOS } from "@/config/demo-data";
import { TAP_SOURCE, TapEventSchema } from "@/domain/a1/schema";
import { useDemoStore } from "./demo-store";

afterEach(() => {
  useDemoStore.getState().resetDemo();
  vi.unstubAllGlobals();
});

it("顾客入口重复挂载复用同一事件，每次显式开始的演示各保存一条", () => {
  const { card } = A1_SCENARIOS[0];
  const { ensureTapEvent, startScenarioDemo } = useDemoStore.getState();
  const firstDemo = startScenarioDemo(card);
  const opened = ensureTapEvent(card);
  const secondDemo = startScenarioDemo(card);

  expect(ensureTapEvent(card).eventId).toBe(opened.eventId);
  expect(secondDemo.eventId).not.toBe(firstDemo.eventId);
  expect(useDemoStore.getState().tapEvents.map((event) => event.source)).toEqual([
    TAP_SOURCE.SCENARIO_DEMO,
    TAP_SOURCE.CARD_OPEN,
    TAP_SOURCE.SCENARIO_DEMO,
  ]);
});

it("局域网 HTTP 页面没有 randomUUID 时也能启动合法的匿名演示事件", () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const event = useDemoStore.getState().startScenarioDemo(A1_SCENARIOS[0].card);
  expect(TapEventSchema.parse(event)).toEqual(event);
  expect(event.eventId).toMatch(/^[a-f0-9-]{14}4/);
});
