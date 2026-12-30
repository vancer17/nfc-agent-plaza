/**
 * 工厂 Agent 的单轮草稿工具。用当前模板和增量构造完整草稿，统一交给领域契约校验。
 * 本工具既不接触订单记录，也没有权限连接外部数据库、发布应用或执行代码。
 */
import { z } from "zod";
import { assertCompatible, factorySpecSchema, templates, type FactorySpec } from "../../domain/app-factory/model.ts";

const { kind, fields, title, statuses } = factorySpecSchema.shape;
const { key, label, type, internal } = fields.element.shape;

const patch = z.strictObject({
  title: title.optional().describe("仅在要更改应用名称时设置"),
  add: z.array(z.strictObject({
    key: key.describe("新的稳定英文键，使用小写字母和下划线。如 pickup_date、locker"),
    label, type: type.exclude(["status"]), internal: internal.describe("柜号、个人信息、内部备注等仅店内查看时为 true"),
  })).max(11).optional().describe("新增选填字段。不能重复提交已存在字段"),
  rename: z.array(z.strictObject({ key, label })).max(16).optional().describe("按已有 key 更改字段名称"),
  restrict: z.array(key).max(11).optional().describe("将已有的非核心列改成仅店内可见"),
});
const initial = patch.extend({
  kind: kind.describe("最接近的门店业务模板"),
  omit: z.array(key).max(11).optional().describe("原单据或需求不需要的模板选填列，填写列的 key"),
  statuses: statuses.optional().describe("单据中明确列出且不同于模板的互斥进度，按业务顺序列出"),
});
const clarify = z.strictObject({
  question: z.string().trim().min(1).max(140).describe("请用户补充什么信息，或指出不支持的操作与可选做法，不含资料原文"),
});

/** 从实际验证规则生成嵌套类型内联的 Schema，避免原生动态工具丢失引用定义。 */
function tool(name: string, description: string, schema: z.ZodObject) {
  return {
    name, description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7", reused: "inline", io: "input" }),
  };
}

/** 只允许按稳定列键编辑或追加配置，复用模板时可按单据裁剪选填列。 */
function applyProposal(args: unknown, current?: FactorySpec): FactorySpec {
  const parsed = current ? patch.safeParse(args) : initial.safeParse(args);
  if (!parsed.success) {
    const problem = parsed.error.issues[0];
    throw new Error("检查工具参数 " + problem.path.join(".") + "，只提交本次差异，列键使用英文字母开头的小写英文、数字和下划线。");
  }
  const changes: Partial<z.infer<typeof initial>> = parsed.data;
  const base = current ?? (changes.kind ? templates[changes.kind] : undefined);
  if (!base) throw new Error("缺少要修改的原应用。");
  const draft = structuredClone(base);
  if (changes.title) draft.title = changes.title;
  if (changes.statuses) draft.statuses = changes.statuses;
  for (const omitted of changes.omit ?? []) {
    const index = draft.fields.findIndex(
      /** 仅在首次建单时允许排除模板的选填列。 */
      (field): boolean => field.key === omitted && !field.required,
    );
    if (index === -1) throw new Error("只能省略模板已有的选填列。");
    draft.fields.splice(index, 1);
  }
  const available = new Map<string, FactorySpec["fields"][number]>();
  for (const field of draft.fields) available.set(field.key, field);
  for (const rename of changes.rename ?? []) {
    const column = available.get(rename.key);
    if (!column) throw new Error("改名时请填写已有列的 key。");
    column.label = rename.label;
  }
  for (const restricted of changes.restrict ?? []) {
    const column = available.get(restricted);
    if (!column) throw new Error("仅能限制已有列的可见性。");
    column.internal = true;
  }
  for (const column of changes.add ?? []) draft.fields.push({ ...column, required: false });
  const checked = factorySpecSchema.safeParse(draft);
  if (!checked.success) throw new Error("请保留五个核心列及其类型和可见性，字段名、键和进度不可重复，最多 16 列。");
  if (current) {
    assertCompatible(current, checked.data);
    if (JSON.stringify(current) === JSON.stringify(checked.data)) throw new Error("草稿未发生变化，请检查已有字段或要求用户说明。");
  }
  return checked.data;
}

/** 绑定本轮既有配置，工具调用只能暂存一个校验通过的草稿或一个待澄清的问题。 */
export function proposalTools(current?: FactorySpec) {
  let spec: FactorySpec | undefined, question: string | undefined;
  const tools = [
    tool("propose_draft", current ? "对现有应用提交全部兼容变更，保留未提及的列。" : "选定模板并一次提交全部建单差异。", current ? patch : initial),
    tool("clarify", "需求无法判断、超出允许范围或图像不清时，请经营者补充或调整。没有写入。", clarify),
  ];
  return {
    tools,
    /** 将修正意见只反馈给原生工具循环，避免错误参数或模型答复被业务层当作草稿。 */
    async call(_callId: string, name: string, args: unknown): Promise<{ success: boolean; text: string }> {
      if (spec || question) return { success: false, text: "本轮已经提交，请结束作答。" };
      if (name === "clarify") {
        question = clarify.safeParse(args).data?.question;
        return question ? { success: true, text: "已记录问题。" } : { success: false, text: "请提供简短、明确的问题。" };
      }
      if (name !== "propose_draft") return { success: false, text: "未授权的工具。" };
      try {
        spec = applyProposal(args, current);
        return { success: true, text: "草稿结构校验通过，等待经营者核对。请结束作答。" };
      } catch (error) {
        return { success: false, text: error instanceof Error ? error.message : "请检查本次差异。" };
      }
    },
    /** 只在原生回合成功收尾后读取。正文不能作为可执行配置。 */
    result(): { spec?: FactorySpec; question?: string } { return { spec, question }; },
  };
}
