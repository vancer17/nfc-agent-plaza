/**
 * 应用工厂的模板、表单与公开契约。样例只用于草稿，工厂外部看不到物理表绑定。
 * 稳定英文键用于跨版本读写，商户看到的中文标签可以独立演进。
 */
import { z } from "zod";

/** 单次需求最大字符数，识别和追加对话共用。 */
export const factoryPromptLimit = 1000;
/** 单份照片或表格的二进制上限，不含 multipart 封装。 */
export const factoryUploadLimit = 8 * 1024 * 1024;

const field = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  label: z.string().trim().min(1).max(24),
  type: z.enum(["text", "number", "date", "multiline", "status"]),
  required: z.boolean(),
  internal: z.boolean(),
});

/** 模板可渲染的登记字段，不接受代码、表达式和外部动作。 */
export type FactoryField = z.infer<typeof field>;

/** 按是否为核心字段设置默认的可填范围。 */
function column(key: string, label: string, type: FactoryField["type"] = "text",
  required = true, internal = false): FactoryField {
  return { key, label, type, required, internal };
}

/** 核心字段均必填且使用固定类型，只有一个状态。 */
const core = new Map([
  ["code", "text"], ["customer", "text"], ["date", "date"], ["item", "text"], ["status", "status"],
]);

/** 在识别、核对和执行前共用同一契约，限制字段总量与可写范围。 */
export const factorySpecSchema = z.strictObject({
  kind: z.enum(["laundry", "pet", "book"]),
  title: z.string().trim().min(1).max(32),
  fields: z.array(field).min(core.size).max(16),
  statuses: z.array(z.string().trim().min(1).max(16)).min(2).max(8),
}).refine(/** 防止重复列、状态歧义和缺少主业务键的草稿。 */ (spec): boolean => {
  const keys = new Set<string>(), labels = new Set<string>();
  for (const f of spec.fields) {
    if (keys.has(f.key) || labels.has(f.label) || ["constructor", "prototype", "id"].includes(f.key)) return false;
    if (core.has(f.key)) {
      if (core.get(f.key) !== f.type || !f.required || f.internal) return false;
    } else if (f.type === "status") return false;
    keys.add(f.key);
    labels.add(f.label);
  }
  for (const key of core.keys()) if (!keys.has(key)) return false;
  return new Set(spec.statuses).size === spec.statuses.length;
}, "请保留五个必填核心字段，并检查字段名、类型及进度选项是否重复。");

/** 生成与发布的完整应用结构。 */
export type FactorySpec = z.infer<typeof factorySpecSchema>;
/** 首批可搭建的三类单据。 */
export type FactoryKind = FactorySpec["kind"];

/** 兼容性检查只允许安全扩展。以稳定键比较，不依赖显示顺序。 */
export function assertCompatible(before: FactorySpec, after: FactorySpec): void {
  if (before.kind !== after.kind || JSON.stringify(before.statuses) !== JSON.stringify(after.statuses)) {
    throw new Error("已有应用不能替换业务类型或进度选项。");
  }
  const next = new Map<string, FactoryField>();
  for (const f of after.fields) next.set(f.key, f);
  for (const f of before.fields) {
    const other = next.get(f.key);
    if (!other || other.type !== f.type || other.required !== f.required || (f.internal && !other.internal)) {
      throw new Error("已有字段不能删除、换类型、修改必填性或解除内部限制。");
    }
    next.delete(f.key);
  }
  for (const f of next.values()) if (f.required) throw new Error("新增字段需要允许旧单留空。");
}

/** 样张与自由需求共用的参考模板。 */
export const templates: Record<FactoryKind, FactorySpec> = {
  /** 单店收衣、清洗和取件。 */
  laundry: {
    kind: "laundry", title: "洗护工单",
    fields: [
      column("code", "单号"), column("customer", "顾客称呼"), column("date", "收衣日期", "date"),
      column("item", "衣物名称"), column("quantity", "件数", "number", false),
      column("amount", "洗护费用（元）", "number", false), column("note", "衣物备注", "text", false, true),
      column("status", "当前进度", "status"),
    ],
    statuses: ["已收衣", "清洗中", "可取件", "已取走"],
  },
  /** 寄养入住与离店，仅可试用。 */
  pet: {
    kind: "pet", title: "宠物寄养",
    fields: [
      column("code", "寄养单号"), column("customer", "主人称呼"), column("date", "入住日期", "date"),
      column("item", "宠物昵称"), column("species", "宠物种类", "text", false),
      column("departure", "计划离店日期", "date", false), column("feeding", "喂养要求", "text", false, true),
      column("status", "当前状态", "status"),
    ],
    statuses: ["待入住", "已入住", "已离店"],
  },
  /** 预约管理仅作登记，不承诺排班和冲突检测。 */
  book: {
    kind: "book", title: "理发预约",
    fields: [
      column("code", "预约编号"), column("customer", "顾客称呼"), column("date", "预约日期", "date"),
      column("item", "服务项目"), column("slot", "预约时段", "text", false), column("status", "预约状态", "status"),
    ],
    statuses: ["待确认", "已确认", "已取消"],
  },
};

/** 首次搭建时写入隔离表的虚构数据，绝不取附件中的顾客信息。 */
export const examples: Record<FactoryKind, Record<string, string>[]> = {
  /** 洗衣样例。 */
  laundry: [
    { code: "QH-1026", customer: "韩女士", date: "2026-12-30", item: "藏青风衣", quantity: "1", amount: "58", note: "领口油渍", status: "已收衣" },
    { code: "QH-1027", customer: "周先生", date: "2026-12-30", item: "羊毛外套", quantity: "2", amount: "86", note: "单独洗涤", status: "清洗中" },
  ],
  /** 寄养样例。 */
  pet: [
    { code: "JY-008", customer: "程女士", date: "2026-12-30", item: "栗子", species: "猫", departure: "2027-01-03", feeding: "每日两次干粮", status: "已入住" },
    { code: "JY-009", customer: "苏先生", date: "2026-12-31", item: "泡芙", species: "狗", status: "待入住" },
  ],
  /** 预约样例。 */
  book: [
    { code: "BK-001", customer: "罗女士", date: "2027-01-02", item: "精剪", slot: "09:00–10:00", status: "待确认" },
    { code: "BK-002", customer: "周先生", date: "2027-01-02", item: "洗吹", slot: "10:00–11:00", status: "已确认" },
  ],
};

/** 供用户选择的真实修改指令。 */
export const suggestions: Record<FactoryKind, string> = {
  /** 加入内外有别的取件信息。 */
  laundry: "加上预计取件日期，取件柜号只给店里看。",
  /** 记录多行照护要求。 */
  pet: "加一个每日照护记录，能填多行文字。",
  /** 指定发型师。 */
  book: "增加选填的指定发型师，在列表中也显示。",
};

/** 公开行只包含当前版本的列。 */
export type FactoryRow = { id: number; values: Record<string, string> };
/** 检查结果绑定当前草稿，每项都来自实际校验。 */
export type FactoryCheck = { passed: boolean; items: { label: string; detail: string; ok: boolean }[] };
/** 工厂可见应用。不包含工作区、授权凭据、会话令牌或底层数据库地址。 */
export type FactoryApp = {
  id: string; shopId: string; shopName: string; spec: FactorySpec; revision: number;
  history: { role: "user" | "assistant"; text: string }[];
  check: FactoryCheck | null; live: FactorySpec | null; version: number; active: boolean;
  previous: boolean; changed: boolean; canUndo: boolean;
  task: { action: "create" | "modify" | "check" | "repair" | "publish"; stage: string; error: string | null; id: string } | null;
  updatedAt: number;
};

/** 目录只需要应用名称和启用情况，不带各店的字段、对话与核验详情。 */
export type FactorySummary = Pick<FactoryApp, "id" | "shopId" | "shopName" | "active" | "version" | "changed"> & {
  title: string; stage: string | null;
};

/** 限制前端可发起的意图。服务端仍须逐项核对状态与版本。 */
export const factoryOperation = z.enum(["modify", "undo", "check", "repair", "publish", "rollback", "pause", "retry", "stop"]);
/** 经营者明确发起的操作。 */
export type FactoryOperation = z.infer<typeof factoryOperation>;
