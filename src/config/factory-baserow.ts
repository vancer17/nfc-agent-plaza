/**
 * AI 应用工厂的 Baserow 接入配置，仅从广场服务端进程读取。
 * 连接参数缺失或不合法时隐藏入口，不改变现有站点及其他 Agent 的启动条件。
 */
import { z } from "zod";

/** 初始化命令与运行期连接复用同一服务账号和目标地址契约。 */
export const factoryBaserowLogin = z.object({
  /** Baserow 根地址，只有本机回环允许明文连接。 */
  FACTORY_BASEROW_URL: z.string().refine(/** 拒绝带凭据、路径或查询串的根地址。 */ (value: string): boolean => {
    const url = URL.parse(value);
    return !!url && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/" &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)));
  }),
  /** 仅加入工厂工作区的非站点管理员账号。 */
  FACTORY_BASEROW_EMAIL: z.email(),
  /** 数据 API 用服务账号换取临时 JWT，密钥不返回前端。 */
  FACTORY_BASEROW_PASSWORD: z.string().min(1),
});

/** 仅接受可以安全写入单行私有环境文件的端点密钥。 */
export const factoryBaserowKey = z.string().regex(/^[A-Za-z0-9_.~+/=-]{16,256}$/);

const connection = factoryBaserowLogin.extend({
  /** 独立工作区数据库的整数 ID，禁止由会话指定。 */
  FACTORY_BASEROW_DATABASE_ID: z.coerce.number().int().positive(),
  /** 仅授权建表和加列的工作区 MCP 端点密钥。 */
  FACTORY_BASEROW_MCP_KEY: factoryBaserowKey,
});

/** 根据完整的配置契约判断是否展示入口，不与外部服务通信。 */
export function factoryConfigured(): boolean {
  return connection.safeParse(process.env).success;
}

/** 返回当次存储请求的接入参数。禁止记录带密钥的解析输入或校验错误。 */
export function factoryBaserowConfig(): z.infer<typeof connection> | null {
  const parsed = connection.safeParse(process.env);
  return parsed.success ? parsed.data : null;
}
