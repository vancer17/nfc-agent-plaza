/**
 * 应用工厂的服务端存储边界。仅按通过审核的领域结构调用 Baserow 原生 MCP 建表和加列。
 * 工单通过数据库 API 读写。物理表和列的标识保存在服务端，浏览器与模型不能指定。
 */
import { z } from "zod";
import { factoryBaserowConfig } from "@/config/factory-baserow";
import { factorySpecSchema, type FactoryRow, type FactorySpec } from "@/domain/app-factory/model";
import { boundedBody, RequestError } from "@/server/request";

const identifier = z.number().int().positive();
const tableName = z.string().regex(/^af_[a-f0-9]{32}_(draft|live)$/);
const key = factorySpecSchema.shape.fields.element.shape.key;

/** 跨请求持久化的表绑定。稳定列键映射到物理 ID，展示名称可独立演进。 */
export const factoryTableSchema = z.strictObject({
  id: identifier,
  database: identifier,
  name: tableName,
  columns: z.record(key, identifier),
});

/** 一份草稿或正式版本使用的服务端物理表映射。 */
export type FactoryTable = z.infer<typeof factoryTableSchema>;

const identity = z.object({ id: identifier, database_id: identifier, name: z.string() });
const fields = z.array(z.object({
  id: identifier, name: z.string(), type: z.string(), primary: z.boolean(),
  field_constraints: z.array(z.object({ type_name: z.string() })),
}));
const unique = "unique_with_empty";
const rowSchema = z.looseObject({ id: identifier });
const rpc = z.object({
  id: z.literal(1),
  result: z.object({
    isError: z.literal(false).optional(), content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
  }),
});
const tableResult = z.object({
  created_tables: z.array(z.object({ id: identifier })),
  reused_tables: z.array(z.object({ id: identifier })),
});

/** 不将上游响应、堆栈、字段值或认证信息回显给终端用户。 */
function storageError(): RequestError {
  return new RequestError(502, "应用数据服务未能完成操作，请刷新核对后重试。");
}

/** 不吞掉协议变化或读回异常，避免错误的版本被标记为已通过。 */
function read<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw storageError();
  return result.data;
}

/** 将缺失的物理列视为错误。仅将 Baserow 返回的空单元格映射为空串。 */
function rowOf(table: FactoryTable, row: z.infer<typeof rowSchema>): FactoryRow {
  const values: Record<string, string> = {};
  for (const [name, id] of Object.entries(table.columns)) {
    const value = row["field_" + id];
    if (typeof value !== "string" && value !== null) throw storageError();
    values[name] = value ?? "";
  }
  return { id: row.id, values };
}

/** 为本次请求建立可中止的 Baserow 连接，账号会话和已验证的表不跨请求共享。 */
export function factoryStorage(signal: AbortSignal) {
  const config = factoryBaserowConfig();
  if (!config) throw new RequestError(503, "请先配置应用工厂的独立数据服务。");
  const { FACTORY_BASEROW_URL: base, FACTORY_BASEROW_DATABASE_ID: database, FACTORY_BASEROW_MCP_KEY: mcpKey,
    FACTORY_BASEROW_EMAIL: email, FACTORY_BASEROW_PASSWORD: password } = config;
  let authorization: string | undefined;
  const verified = new Map<number, string>();

  /** 只向配置的根地址发起有限时、有限响应长度的请求，写操作遇到网络错误不盲重试。 */
  async function send(path: string, method: string, auth?: string, body?: object): Promise<unknown> {
    const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
    if (auth) headers.set("Authorization", auth);
    try {
      const response = await fetch(new URL(path, base), {
        method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (response.status === 204) return null;
      const data: unknown = JSON.parse((await boundedBody(response, 4 * 1024 * 1024)).toString("utf8"));
      if (response.ok) return data;
      if (response.status === 400 && z.object({ error: z.literal("ERROR_FIELD_DATA_CONSTRAINT") }).safeParse(data).success) {
        throw new RequestError(409, "此单号已登记，请核对原单或更换单号。");
      }
      if (response.status === 404 && path.startsWith("/api/database/rows/")) {
        throw new RequestError(404, "记录不存在，请刷新后重试。");
      }
      throw storageError();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof RequestError && [409, 404].includes(error.status)) throw error;
      throw storageError();
    }
  }

  /** 业务数据与单号约束走 REST，短期 JWT 仅在本次操作内复用。 */
  async function rest(path: string, method = "GET", body?: object): Promise<unknown> {
    if (!authorization) {
      const login = await send("/api/user/token-auth/", "POST", undefined, { email, password });
      authorization = "JWT " + read(z.object({ access_token: z.string().min(1) }), login).access_token;
    }
    return send("/api/database/" + path, method, authorization, body);
  }

  /** Baserow 的无状态 JSON-RPC 入口。只能按固定参数发送建表及增量加列两类工具。 */
  async function mcp(name: "create_tables" | "create_fields", args: object): Promise<unknown> {
    const reply = await send("/mcp", "POST", "Bearer " + mcpKey, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    const content = read(rpc, reply).result.content[0].text;
    try { return JSON.parse(content); } catch { throw storageError(); }
  }

  /** 即使配置或备份被切换，也必须同时匹配数据库、表 ID 和含应用标识的稳定表名。 */
  async function verify(table: FactoryTable): Promise<void> {
    if (table.database !== database) throw storageError();
    if (verified.get(table.id) === table.name) return;
    const actual = read(identity, await rest("tables/" + table.id + "/"));
    if (actual.id !== table.id || actual.database_id !== database || actual.name !== table.name) throw storageError();
    verified.set(table.id, table.name);
  }

  /** 用固定 ID 访问真实列，不依赖显示名称或列顺序。 */
  async function schema(table: FactoryTable): Promise<Map<string, z.infer<typeof fields>[number]>> {
    const columns = read(fields, await rest("fields/table/" + table.id + "/"));
    const result = new Map<string, z.infer<typeof fields>[number]>();
    for (const f of columns) result.set(f.name, f);
    for (const [name, id] of Object.entries(table.columns)) {
      if (result.get(name)?.id !== id) throw storageError();
    }
    return result;
  }

  /** 新应用同名重试复用已有表，草稿修改只追加缺失列。业务类型和状态由工厂统一校验。 */
  async function ensure(name: string, spec: FactorySpec, existing?: FactoryTable): Promise<FactoryTable> {
    read(tableName, name);
    const columns = spec.fields.map(/** 多行备注使用长文本，单值字段按原始字符串回读。 */ (f) => ({
      name: f.key, type: f.type === "multiline" ? "long_text" : "text", rich_text: false,
    }));
    let table = existing;
    if (!table) {
      const result = read(tableResult, await mcp("create_tables", {
        database_id: database, tables: [{ name, primary_field_name: "code", fields: columns }],
      }));
      const chosen = [...result.created_tables, ...result.reused_tables];
      if (chosen.length !== 1) throw storageError();
      table = { database, id: chosen[0].id, name, columns: {} };
    }
    if (table.name !== name) throw storageError();
    await verify(table);
    let actual = await schema(table);
    const missing = columns.filter(/** 只追加不存在的列，不覆盖已保存数据。 */ (f): boolean => !actual.has(f.name));
    if (missing.length) {
      await mcp("create_fields", { table_id: table.id, fields: missing });
      actual = await schema(table);
    }
    const code = actual.get("code");
    if (!code?.primary || code.type !== "text") throw storageError();
    if (!code.field_constraints.some(/** 由数据库原子地禁止并发重号。 */ (c): boolean => c.type_name === unique)) {
      await rest("fields/" + code.id + "/", "PATCH", { field_constraints: [{ type_name: unique }] });
      actual = await schema(table);
      if (!actual.get("code")?.field_constraints.some(/** 写入约束后必须读回。 */ (c): boolean => c.type_name === unique)) {
        throw storageError();
      }
    }
    const mapping: Record<string, number> = {};
    for (const f of columns) {
      const target = actual.get(f.name);
      if (target?.type !== f.type) throw storageError();
      mapping[f.name] = target.id;
    }
    return { ...table, columns: mapping };
  }

  /** 先核验表归属，再拼接只含正整数 ID 的行操作路径。 */
  async function path(table: FactoryTable, id?: number): Promise<string> {
    await verify(table);
    return "rows/table/" + table.id + "/" + (id === undefined ? "" : read(identifier, id) + "/");
  }

  return {
    ensure,
    /** 限定单页读取数量并投影本版本可见列。 */
    async list(table: FactoryTable, page: number): Promise<{ rows: FactoryRow[]; total: number }> {
      const input = await rest(await path(table) + "?size=20&page=" + read(identifier, page));
      const result = read(z.object({ count: z.number().int().nonnegative(), results: z.array(rowSchema).max(20) }), input);
      return { total: result.count, rows: result.results.map(/** 转成领域记录。 */ (r): FactoryRow => rowOf(table, r)) };
    },
    /** 从物理表重新读取单条记录，供编辑初始化和提交结果核对。 */
    async get(table: FactoryTable, id: number): Promise<FactoryRow> {
      const result = rowOf(table, read(rowSchema, await rest(await path(table, id))));
      if (result.id !== id) throw storageError();
      return result;
    },
    /** 只写入本次给出的字段，回退版本时不会覆盖新版本的额外列。 */
    async save(table: FactoryTable, values: Record<string, string>, id?: number): Promise<FactoryRow> {
      const body: Record<string, string> = {};
      for (const [name, value] of Object.entries(values)) {
        if (!Object.hasOwn(table.columns, name)) throw storageError();
        body["field_" + table.columns[name]] = value;
      }
      const input = await rest(await path(table, id), id === undefined ? "POST" : "PATCH", body);
      const result = rowOf(table, read(rowSchema, input));
      if (id !== undefined && result.id !== id) throw storageError();
      return result;
    },
    /** 仅清理草稿中由核验流程创建的临时记录，正式表禁止删除。 */
    async remove(table: FactoryTable, id: number): Promise<void> {
      if (!table.name.endsWith("_draft")) throw storageError();
      await rest(await path(table, id), "DELETE");
    },
  };
}
