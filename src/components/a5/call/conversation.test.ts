/**
 * 顾客通话状态回归。用可控返回时机覆盖页面重拨、资料被撤回和旧回答迟到。
 * 门店发布、授权和事务另由服务端真实数据库测试覆盖。
 */
import { afterEach, expect, test, vi } from "vitest";
import type { A5Call, A5Reply } from "@/domain/a5/types";
import { Conversation } from "./conversation";

const entry = { cardId: "point" };
const call: A5Call = {
  callId: "test", voiceEnabled: false,
  store: {
    shopId: "test", name: "工作室", address: "", hours: "", pointLabel: "入口",
    pointDetail: "", introduction: "欢迎", guidance: "", allowSelection: true, faqs: [],
    items: [{ id: "tool", name: "设备", typeLabel: "设备", detail: "", price: { kind: "negotiable" } }],
  },
};
const choice: A5Reply = {
  turn: 1, selection: [{ id: "tool", quantity: 1 }], summary: null,
  estimate: { knownFen: null, pendingIds: ["tool"] }, itemIds: ["tool"], reply: "已更新。",
};

afterEach(/** 不在用例间保留网络拦截。 */ () => vi.unstubAllGlobals());

test("挂断后只保留本页出示结果，重拨不会沿用旧意向或旧问答", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(call))
    .mockResolvedValueOnce(Response.json(choice))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ ...call, callId: "next" })));
  const client = new Conversation();
  await client.join(entry, false);
  await client.send({ kind: "ask", text: "请帮我记下设备" });
  client.hangup();
  expect(client.read().result?.selection).toHaveLength(1);
  await client.join(entry, false);
  expect(client.read().call?.callId).toBe("next");
  expect(client.read().result).toBeUndefined();
  expect(client.read().lines).toHaveLength(1);
});

test("资料失效时停止访问，连同旧投影和报价一并清理", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(call))
    .mockResolvedValueOnce(Response.json(choice))
    .mockResolvedValueOnce(Response.json({ error: "资料已更新" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({})));
  const client = new Conversation();
  await client.join(entry, false);
  await client.send({ kind: "set", id: "tool", quantity: 1 });
  await client.verify();
  expect(client.read()).toMatchObject({
    stage: "welcome", call: undefined, result: undefined, lines: [], notice: "资料已更新",
  });
});

test("新问题打断上一轮后，晚到的旧答不能覆盖字幕和意向", async () => {
  let finish: (result: Response) => void = () => {};
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(call))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(Response.json({ ...choice, turn: 0, selection: [] }))
    .mockResolvedValueOnce(Response.json({ ...choice, turn: 2, reply: "没有选择。", selection: [] })));
  const client = new Conversation();
  await client.join(entry, false);
  const stale = client.send({ kind: "ask", text: "选设备" });
  await client.send({ kind: "ask", text: "别选了" });
  finish(Response.json(choice));
  await stale;
  expect(client.read().result?.selection).toEqual([]);
  expect(client.read().lines.at(-1)?.text).toBe("没有选择。");
});
