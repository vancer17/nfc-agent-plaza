/** 碰卡店长的单轮工具。只读本次接待的公开资料，意向修改暂存在当前调用内，整轮成功才落库。 */
import { tool } from "ai";
import { z } from "zod";
import { estimate } from "@/domain/a5/pricing";
import { fenText, priceText } from "@/domain/catalog-price";
import type { A5Action, A5Choice, A5Item, A5Reply } from "@/domain/a5/types";
import { RequestError } from "@/server/request";
import type { Conversation, Snapshot } from "./session";

/** 只允许在当前门店发布版本内引用序号，服务器在同一快照内解析成稳定 ID。 */
const itemNo = z.number().int().positive();
const list = z.array(z.object({
  no: itemNo, quantity: z.number().int().min(1).max(99),
}).strict()).max(30);

/** 对话结束只需一段口语和可选的卡片编号与沟通摘要。 */
export const answerSchema = z.object({
  text: z.string().trim().min(1).max(280).describe("给顾客的简短口语。只在顾客屏幕展示，不能提供或询问是否代办、下单或转接"),
  cards: z.array(itemNo).max(8).optional().describe("本轮需要展示的项目编号，按介绍次序排列"),
  summary: z.string().trim().max(400).optional().describe("仅顾客主动要求出示时填写需求和待确认事项"),
}).strict();

/** 已校验的本轮最终回答。 */
type Answer = z.infer<typeof answerSchema>;

/** 项目范围、数量和去重规则由直接编辑与模型工具共用。 */
function validChoice(items: A5Item[], choices: A5Choice[]): void {
  const ids = new Set(items.map(/** 本次有效稳定 ID。 */ item => item.id));
  if (choices.length > 30) throw new RequestError(422, "一次最多记录 30 个不同项目。");
  for (const item of choices) {
    if (!ids.delete(item.id)) throw new RequestError(422, "请从本店当前开放项目中选择，每项只记录一次。");
  }
}

/** 只修改本轮意向，对同一数量的重放保持幂等，并记住上次选择供顾客恢复。 */
function replace(state: Snapshot, choices: A5Choice[]): void {
  const { store, conversation } = state;
  if (!store.allowSelection) throw new RequestError(422, "本店未开放记录意向。");
  validChoice(store.items, choices);
  if (JSON.stringify(choices) !== JSON.stringify(conversation.result.selection)) {
    conversation.previous = conversation.result.selection;
    conversation.result.selection = choices;
    conversation.result.estimate = estimate(store.items, choices);
  }
}

/** 生成手动修改的本地结果。出示时只取顾客原话和本人的选择，不代发给店员。 */
export function directAction(state: Snapshot, turn: number, action: Exclude<A5Action, {kind: "ask"}>): Conversation {
  const { conversation, store } = state;
  const { result } = conversation;
  if (action.kind === "set") {
    if (!store.items.some(/** 直接编辑亦复核归属。 */ item => item.id === action.id)) throw new RequestError(422, "找不到这个项目。");
    const choices = result.selection.filter(/** 修改使用绝对数量。 */ choice => choice.id !== action.id);
    if (action.quantity) choices.push({ id: action.id, quantity: action.quantity });
    replace(state, choices);
    result.reply = "已更新你的选择。";
    result.summary = null;
  } else {
    const recent = conversation.history.slice(-3).map(/** 仅取最近的顾客提问。 */ entry => entry.question.slice(0, 160));
    result.summary = result.summary || (recent.length ? "最近的咨询\n" + recent.join("\n") : "请帮我确认以下选择。");
    result.reply = "给店员看一下这个页面就好。";
  }
  result.turn = turn;
  return conversation;
}

/** 通过唯一项目编号投影顾客卡片，不接受模型提交的名称、单价、图片或合计。 */
function byNumber(items: A5Item[], no: number): A5Item {
  const item = items[no - 1];
  if (!item) throw new RequestError(422, "项目编号不在本次公开范围。");
  return item;
}

/** 构造本轮 SDK 原生工具集。没有项目时不提供项目工具，报价与意向权限分别判断。 */
export function managerTools(state: Snapshot) {
  const { store, conversation } = state;
  const { items } = store;

  /** 模型只能按当前目录中的序号寻址，序号与当前版本内的稳定 ID 一一对应。 */
  function choices(numbers: z.infer<typeof list>): A5Choice[] {
    const selected = numbers.map(/** 把编号绑定到稳定 ID。 */ ({ no, quantity }) => ({ id: byNumber(items, no).id, quantity }));
    validChoice(items, selected);
    return selected;
  }

  /** 返回模型可读的意向和报价，未知部分不参与合计。 */
  function describe(rows: A5Choice[]) {
    const { knownFen, pendingIds } = estimate(items, rows);
    return {
      entries: rows.map(/** 组织有出处的金额与数量。 */ row => {
        const index = items.findIndex(/** 查询有效项目。 */ item => item.id === row.id);
        const item = items[index];
        return { no: index + 1, name: item.name, quantity: row.quantity, price: priceText(item.price) || "未标价" };
      }),
      total: pendingIds.length || knownFen === null ? null : fenText(knownFen),
      subtotal: pendingIds.length && knownFen !== null ? fenText(knownFen) : null,
      confirm: pendingIds.map(/** 将待确认的名称明确列出。 */ id => items.find(item => item.id === id)?.name),
    };
  }

  /** 仅向模型传递业务字段。初次请求使用简短目录，大目录由工具按页查询。 */
  function details(item: A5Item, index: number) {
    return { no: index + 1, name: item.name, type: item.typeLabel, detail: item.detail, price: priceText(item.price) };
  }

  const tools = {
    answer: tool({
      description: "自助咨询，答完即停。严禁提出、承诺或询问是否代办下单、预约、联系或转接。推荐、对比或报价时用 cards 高亮有关项目。需要给店员看时附 summary。",
      inputSchema: answerSchema,
    }),
    ...(store.faqs.length > 0 && {
      lookupStore: tool({
        description: "按本店问题编号查询公开的常见问答。没有匹配答案时向店员确认。",
        inputSchema: z.object({ numbers: z.array(itemNo).min(1).max(6) }),
        /** 返回指定的问题和答案，不读取其他内部资料。 */
        execute: async ({ numbers }) => numbers.map(/** 仅查询当前店。 */ no => store.faqs[no - 1]).filter(Boolean),
      }),
    }),
    ...(items.length > 0 && {
      findItems: tool({
        description: "用项目名称、类型、属性的短词匹配，多个词取并集。空数组浏览全部，每页十项。",
        inputSchema: z.object({ terms: z.array(z.string().trim().min(1).max(48)).max(6), page: z.number().int().min(1).max(30) }),
        /** 只读查询，不会替顾客更改意向。 */
        execute: async ({ terms, page }) => {
          const found = items.map(details).filter(/** 任一短词命中公开描述即可。 */ item =>
            !terms.length || terms.some(/** 每项字段固定，不按行业分支。 */ term =>
              [item.name, item.type, item.detail].some(/** 支持自定义英文名。 */ field => field.toLowerCase().includes(term.toLowerCase()))));
          return { count: found.length, items: found.slice((page - 1) * 10, page * 10) };
        },
      }),
    }),
    ...(store.allowSelection && {
      editSelection: tool({
        description: "帮顾客选、加、减、换、移除并自动试算总价。提交修改后的完整意向及数量，保留不变项。恢复时用 restore=true。无下单能力。",
        inputSchema: z.object({ entries: list, restore: z.boolean() }),
        /** 模型只提交候选内容，撤销和删除都在同一临时快照内进行。 */
        execute: async ({ entries, restore }) => {
          replace(state, restore ? conversation.previous : choices(entries));
          return describe(conversation.result.selection);
        },
      }),
    }),
    ...(items.some(/** 存在可试算项目才提供报价。 */ item => item.price.kind === "fixed" || item.price.kind === "free") && {
      estimate: tool({
        description: "仅在不做任何选择时试算。顾客要选且询价应改用 editSelection。提供项目编号和数量。不会更改意向；未知费用不计入总额。",
        inputSchema: z.object({ entries: list.min(1) }),
        /** 金额均来自已发布价格。 */
        execute: async ({ entries }) => describe(choices(entries)),
      }),
    }),
  };
  const context = {
    name: store.name, introduction: store.introduction, guidance: store.guidance, address: store.address, hours: store.hours,
    point: store.pointLabel, pointDetail: store.pointDetail,
    questions: store.faqs.map(/** 只把题目放入初始上下文，答案按需要查询。 */ (faq, i) => ({ no: i + 1, question: faq.question })),
    count: items.length, items: items.slice(0, 10).map(details),
    selection: describe(conversation.result.selection), recent: conversation.history,
  };
  return { tools, context };
}

/** 校验卡片来源并保留有限的对话历史；生成失败时整个内存副本被丢弃。 */
export function finishAnswer(state: Snapshot, turn: number, question: string, answer: Answer): Conversation {
  const { conversation, store } = state;
  const numbers = new Set(answer.cards ?? []);
  const result: A5Reply = {
    ...conversation.result, turn, reply: answer.text, summary: answer.summary || null,
    itemIds: [...numbers].map(/** 项目引用只能来自当前版本。 */ no => byNumber(store.items, no).id),
  };
  conversation.result = result;
  conversation.history = [...conversation.history.slice(-5), { question, reply: answer.text }];
  return conversation;
}
