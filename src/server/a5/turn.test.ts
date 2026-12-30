// @vitest-environment node
/** 贯通真实 SQLite、公开 HTTP 接口与 SDK 工具循环，仅替代外部模型的网络响应。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/a5/turn/route";
import type { CatalogPrice } from "@/domain/catalog-price";
import type { A5Action, A5Reply } from "@/domain/a5/types";
import { createShop, saveShop } from "@/server/shops/store";
import { readSettings, updateSettings } from "./profile";
import { openCall, readState } from "./session";

let directory: string;
beforeEach(/** 只允许虚构门店和测试凭据。 */ () => {
  directory = mkdtempSync(join(tmpdir(), "plaza-manager-turn-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("A5_API_KEY", "test-key");
});
afterEach(/** 恢复网络并移除临时门店。 */ () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

/** 一个非预设业态的多种项目和报价条件。 */
function setup(includeItems = true) {
  const draft = createShop("owner", { name: "合用工作室", category: "other" });
  const id = draft.merchant.id;
  const prices: CatalogPrice[] = [
    { kind: "fixed", fen: 3900, unit: "本" }, { kind: "range", fen: 5000, maxFen: 10000, unit: "节" },
    { kind: "from", fen: 7500, unit: "小时" }, { kind: "negotiable" }, { kind: "none" }, { kind: "free" },
  ];
  const items = ["手工书", "课程", "场地", "设备", "指导", "参观"].map(/** 预览原始描述不应成为模型资料。 */ (name, i) => ({
    id: "i" + i, merchantId: id, name, type: "custom", typeLabel: "项目", description: "内部说明", price: prices[i], publicDescription: "支持现场咨询",
  }));
  const shop = saveShop("owner", id, { ...draft, items: includeItems ? items : [], status: "active" });
  const initial = readSettings("owner", id);
  const profile = { ...initial.profile, introduction: "在前台登记。" };
  updateSettings("owner", id, { ...initial, profile, publish: true });
  const root = "https://shop.test/api/a5/turn";
  const { body, cookie } = openCall(new Request(root), { cardId: shop.cards[0].cardId });
  const headers = { cookie: cookie!.split(";")[0] };
  return {
    /** 发送一个真实 HTTP 动作。 */
    send: (turn: number, action: A5Action) => POST(new Request(root, {
      method: "POST", headers, body: JSON.stringify({ callId: body.callId, turn, action }),
    })),
    /** 通过服务器状态核对失败是否丢弃整轮。 */
    state: () => readState(new Request(root, { headers }), body.callId),
  };
}

/** 利用供应商兼容格式向 AI SDK 返回指定工具请求，保留 SDK 解析、执行与续推。 */
function provider(...steps: [string, object][]) {
  const inputs: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit): Promise<Response> => {
    inputs.push(String(init.body));
    const step = steps.shift();
    if (!step) return Response.json({ error: "unavailable" }, { status: 503 });
    const [name, input] = step;
    return Response.json({
      id: "test", model: "qwen-plus", object: "chat.completion", created: 1,
      choices: [{ index: 0, finish_reason: "tool_calls", message: {
        role: "assistant", content: "", tool_calls: [{ id: "step" + inputs.length, type: "function",
          function: { name, arguments: JSON.stringify(input) } }],
      } }],
    });
  });
  return inputs;
}

it("只公开送修指引时，模型只可答复。无项目仍能生成纯文字摘要", async () => {
  const { send } = setup(false);
  const inputs = provider(["answer", { text: "在前台登记。" }]);
  expect((await send(1, { kind: "ask", text: "在哪里登记？" })).status).toBe(200);
  const tools = JSON.parse(inputs[0]).tools;
  expect(tools).toHaveLength(1);
  expect(inputs[0]).not.toContain("内部说明");
  const response: A5Reply = await (await send(2, { kind: "summary" })).json();
  expect(response.summary).toContain("在哪里登记");
  expect(response.estimate.knownFen).toBeNull();
  expect((await send(3, { kind: "set", id: "i0", quantity: 2 })).status).toBe(422);
});

it("选项通过模型原生工具执行，固定价乘数量，区间、起价、面议和未提供费用都留待确认", async () => {
  const { send, state } = setup();
  const entries = Array.from({ length: 6 }, (/** 混合多个项目。 */ _, index) => ({ no: index + 1, quantity: index ? 1 : 2 }));
  const inputs = provider(["editSelection", { entries, restore: false }], ["answer", { text: "有些价格需要再确认。", cards: [1, 3] }]);
  const action: A5Action = { kind: "ask", text: "前一个拿两本，其余各一个" };
  expect((await send(1, action)).status).toBe(200);
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).not.toContain("内部说明");
  expect(inputs[0]).toContain("支持现场咨询");
  expect(inputs[1]).toContain("78 元");
  expect(state()).toMatchObject({ itemIds: ["i0", "i2"], estimate: { knownFen: 7800, pendingIds: ["i1", "i2", "i3", "i4"] } });
  expect(await (await send(1, action)).json()).toEqual(state());
  expect(inputs).toHaveLength(2);
  await send(2, { kind: "set", id: "i0", quantity: 0 });
  expect(state().estimate.knownFen).toBe(0);
  await send(3, { kind: "set", id: "i5", quantity: 0 });
  expect(state().estimate.knownFen).toBeNull();
  expect((await send(4, { kind: "set", id: "foreign", quantity: 1 })).status).toBe(422);
  expect(state().turn).toBe(3);
});

it("模型中途失败不提交临时意向，手动编辑仍可用，恢复上次选择也会重新计价", async () => {
  const { send, state } = setup();
  await send(1, { kind: "set", id: "i0", quantity: 2 });
  provider(["editSelection", { entries: [{ no: 1, quantity: 3 }], restore: false }]);
  expect((await send(2, { kind: "ask", text: "再加一本" })).status).toBe(503);
  expect(state().estimate.knownFen).toBe(7800);
  await send(3, { kind: "set", id: "i0", quantity: 1 });
  provider(["editSelection", { entries: [], restore: true }], ["answer", { text: "已恢复。" }]);
  await send(4, { kind: "ask", text: "帮我换回去" });
  expect(state()).toMatchObject({ turn: 4, selection: [{ id: "i0", quantity: 2 }], estimate: { knownFen: 7800 } });
});
