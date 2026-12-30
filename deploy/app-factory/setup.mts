/**
 * 应用工厂独立初始化入口。使用已创建的非管理员账号开通工作区、数据库和限权 MCP。
 * 只操作指定的工厂私有环境文件，不读取、重写或重启广场的现有部署。
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseEnv } from "node:util";
import { z } from "zod";
import { factoryBaserowKey, factoryBaserowLogin } from "../../src/config/factory-baserow.ts";

const entity = z.object({ id: z.number().int().positive(), name: z.string() });
const endpoint = entity.extend({ workspace_id: z.number().positive(), key: factoryBaserowKey, allowed_tools: z.array(z.string()) });
const label = "Agent Plaza Factory";

/** 从列表中选取唯一同名资源，避免重试创建副本或自动接管冲突对象。 */
function named<T extends { name: string }>(items: T[]): T | undefined {
  const matches = items.filter(/** 仅管理初始化命令创建的保留名称。 */ (item: T): boolean => item.name === label);
  if (matches.length > 1) throw new Error("发现同名的工厂资源，请先核对工作区。");
  return matches[0];
}

/** 获取新建或中断后恢复的资源标识和密钥，输入凭据仅留在当前进程。 */
async function provision(env: ReturnType<typeof parseEnv>): Promise<string> {
  const login = factoryBaserowLogin.safeParse(env);
  if (!login.success) throw new Error("请检查工厂私有配置中的地址、邮箱与密码。");
  const { FACTORY_BASEROW_URL: base, FACTORY_BASEROW_EMAIL: email, FACTORY_BASEROW_PASSWORD: password } = login.data;
  const headers = new Headers({ "Content-Type": "application/json" });

  /** 管理调用仅走固定 Baserow 路径，禁止重定向和输出原始错误。 */
  async function api<T>(schema: z.ZodType<T>, path: string, body?: object, method = body ? "POST" : "GET"): Promise<T> {
    const response = await fetch(new URL("/api/" + path, base), {
      method, headers, redirect: "error", body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error("Baserow 初始化失败 " + method + " " + path + " HTTP " + response.status);
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new Error("Baserow 响应不符合约定，请核对服务版本。");
    return parsed.data;
  }

  const user = await api(z.object({ access_token: z.string(), user: z.object({ is_staff: z.boolean() }) }),
    "user/token-auth/", { email, password });
  if (user.user.is_staff) throw new Error("请为工厂新建独立普通账号，禁止使用站点管理员。");
  headers.set("Authorization", "JWT " + user.access_token);
  const workspace = named(await api(entity.array(), "workspaces/")) ?? await api(entity, "workspaces/", { name: label });
  const apps = "applications/workspace/" + workspace.id + "/";
  const app = entity.extend({ type: z.string() });
  const db = named(await api(app.array(), apps)) ??
    await api(app, apps, { name: label, type: "database", init_with_data: false });
  if (db.type !== "database") throw new Error("同名应用类型不符，请核对工厂工作区。");
  const endpoints = await api(endpoint.array(), "mcp/endpoints/");
  const match = named(endpoints.filter(/** 密钥限定到当前工作区。 */ (e): boolean => e.workspace_id === workspace.id));
  const initial = match ?? await api(endpoint, "mcp/endpoints/", { name: label, workspace_id: workspace.id });
  const tools = ["create_tables", "create_fields"];
  const result = await api(endpoint, "mcp/endpoint/" + initial.id + "/", { allowed_tools: tools }, "PATCH");
  if (result.workspace_id !== workspace.id || result.allowed_tools.length !== tools.length ||
    !tools.every(/** 实际工具范围必须与配置一致。 */ (name: string): boolean => result.allowed_tools.includes(name))) {
    throw new Error("工作区或 MCP 授权范围异常，请核对服务版本。");
  }
  return "\nFACTORY_BASEROW_DATABASE_ID=" + db.id + "\nFACTORY_BASEROW_MCP_KEY=" + result.key + "\n";
}

/** 只向运行用户独占的普通文件追加缺失配置，避免写入符号链接、共享文件或终端输出。 */
async function initialize(): Promise<void> {
  const path = process.argv[2];
  if (!path) throw new Error("请输入工厂私有环境文件路径。");
  const fd = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > 65536) {
      throw new Error("请使用当前用户独占的工厂环境文件，权限 0600，大小不超过 64 KiB。");
    }
    const env = parseEnv(await fd.readFile("utf8"));
    if (env.FACTORY_BASEROW_DATABASE_ID || env.FACTORY_BASEROW_MCP_KEY) {
      throw new Error("配置已存在，未覆盖。请检查当前工作区和 MCP 凭据。");
    }
    await fd.appendFile(await provision(env));
    console.info("[应用工厂] 数据库与 MCP 已配置，密钥已追加到指定文件。");
  } finally {
    await fd.close();
  }
}

await initialize();
