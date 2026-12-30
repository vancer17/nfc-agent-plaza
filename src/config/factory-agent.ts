/**
 * AI 应用工厂的模型配置。只在发起搭建对话时读取，使用工厂独立凭据，
 * 未配置时不影响广场的其他服务，也不借用其他 Agent 的密钥。
 */
import { isAbsolute } from "node:path";
import { z } from "zod";

const location = z.string().trim().refine(isAbsolute);
const provider = z.strictObject({
  apiKey: z.string().trim().min(1).regex(/^\S+$/),
  model: z.string().trim().min(1).max(128).default("qwen3.5-plus"),
  baseUrl: z.string().trim().refine(
    /** 接收方须固定为 HTTPS 或本机回环，不允许在地址内夹带凭据和查询参数。 */
    (value: string): boolean => {
      const url = URL.parse(value);
      return !!url && !url.username && !url.password && !url.search && !url.hash &&
        (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)));
    },
  ).default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
});

const runtime = z.union([
  provider.extend({ sandboxDir: location }),
  provider.extend({ binary: location }),
]);

/** 有专用沙箱目录时只经本机套接字连接，配置错误或断连均不回退到 Web 本地执行。 */
export function factoryAgentConfig(): z.infer<typeof runtime> | null {
  const sandboxDir = process.env.FACTORY_SANDBOX_DIR;
  const result = runtime.safeParse({
    ...(sandboxDir === undefined ? { binary: process.env.FACTORY_CODEX_BINARY } : { sandboxDir }),
    apiKey: process.env.FACTORY_RESPONSES_API_KEY,
    model: process.env.FACTORY_RESPONSES_MODEL,
    baseUrl: process.env.FACTORY_RESPONSES_URL,
  });
  if (!result.success) return null;
  return { ...result.data, baseUrl: result.data.baseUrl.replace(/\/+$/, "") };
}
