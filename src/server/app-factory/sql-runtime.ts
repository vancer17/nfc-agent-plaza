/**
 * AI 应用工厂的 SQLPage 私有协议。Web 与任务进程只传有限的工程、版本号与页面请求，
 * 不共享业务库、目录或宿主机执行接口。运行时不可用时禁止静默切换到旧应用。
 */
import { request } from "node:http";
import { z } from "zod";

const version = z.object({ ref: z.string().regex(/^[0-9a-f]{32}$/), digest: z.string().regex(/^[0-9a-f]{64}$/) });
const source = z.record(z.string(), z.string());
const page = z.object({
  status: z.number().int().min(100).max(599), type: z.string(), body: z.string(), location: z.string().optional(),
});

/** 不可变页面与迁移摘要，ref 同时标识独立的数据目录。 */
export type SqlVersion = z.infer<typeof version>;
/** 运行页只传递内部路径及表单，不接收登录令牌或任意请求头。 */
export interface SqlPageRequest {
  path: string;
  method?: "GET" | "POST";
  body?: string;
}
/** 允许网关接收并进一步清理的响应字段。 */
export type SqlPageResponse = z.infer<typeof page>;
/** 试用、检查和正式发布均经过同一个持有数据的受限运行进程。 */
export interface SqlRuntime {
  /** 新建或克隆试用库，在独立副本上执行追加迁移。 */
  build(input: { files: Record<string, string>; base?: string; seed?: string }, signal?: AbortSignal): Promise<SqlVersion>;
  /** 从固定的草稿版本发布页面，只带入上个营业库的数据。 */
  publish(input: { draft: string; digest: string; base?: string }, signal?: AbortSignal): Promise<SqlVersion>;
  /** 返回草稿项目的页面和迁移，排除平台配置。 */
  read(ref: string, signal?: AbortSignal): Promise<Record<string, string>>;
  /** 在指定版本执行本站页面请求。 */
  request(ref: string, input: SqlPageRequest, signal?: AbortSignal): Promise<SqlPageResponse>;
  /** 仅限试用库。未指定表名时读取表名和建表语句。 */
  inspect(ref: string, table?: string, signal?: AbortSignal): Promise<Record<string, unknown>[]>;
  /** 即时回收测试用临时草稿，禁止删除正式版。 */
  drop(ref: string, signal?: AbortSignal): Promise<void>;
  /** 根据目录快照移除超过保护期且无人引用的版本，返回释放数。 */
  prune(keep: string[], signal?: AbortSignal): Promise<number>;
}

/** 创建私有套接字客户端，设置总等待期限并拒绝不符合协议的响应。不自动重放业务写入。 */
export function createSqlRuntime(socketPath: string): SqlRuntime {
  /** 传输一条受限命令。运行时的业务错误只返回适合调用方显示的摘要。 */
  async function invoke<T>(op: string, input: object, schema: z.ZodType<T>, abort?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(30_000);
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
    const body = JSON.stringify(input);
    try {
      const result = await new Promise<Buffer>(
        /** 一次 HTTP 请求对应一个控制连接，不复用被取消的套接字。 */
        (resolve, reject): void => {
          const req = request({
            socketPath, method: "POST", path: "/" + op, agent: false, signal,
            headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
          }, /** 按字节检查响应，避免超大页面占用 Web 内存。 */
          (response): void => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            response.on("data", /** 按顺序合并报文，超限时中止上游。 */
              (chunk: Buffer): void => {
                bytes += chunk.length;
                if (bytes > 4 * 1024 * 1024) response.destroy(new Error("应用页面过大"));
                else chunks.push(chunk);
              });
            response.on("error", reject);
            response.on("end", /** 完整收到后统一校验 JSON 结构。 */
              (): void => resolve(Buffer.concat(chunks)));
          });
          req.on("error", reject);
          req.end(body);
        });
      const value: unknown = JSON.parse(result.toString("utf8"));
      const fault = z.object({ error: z.string() }).safeParse(value);
      if (fault.success) throw new RuntimeFault(fault.data.error);
      return schema.parse(value);
    } catch (error) {
      abort?.throwIfAborted();
      if (error instanceof RuntimeFault) throw error;
      throw new Error(timeout.aborted ? "应用运行超时，请稍后再试。" : "应用运行服务暂时不可用。", { cause: error });
    }
  }
  return {
    /** 将完整文件及可选迁移基线发送到试用环境。 */
    build: (input, signal) => invoke("build", input, version, signal),
    /** 按已通过检查的摘要准备候选正式版。 */
    publish: (input, signal) => invoke("publish", input, version, signal),
    /** 读取已保存的代码。 */
    read: (ref, signal) => invoke("read", { ref }, source, signal),
    /** 网关已核实归属的独立请求。 */
    request: (ref, input, signal) => invoke("request", { ref, ...input }, page, signal),
    /** 限量读取草稿测试数据。 */
    inspect: (ref, table, signal) => invoke("inspect", { ref, table }, z.array(z.record(z.string(), z.unknown())), signal),
    /** 删除单次验证副本。 */
    drop: async (ref, signal) => { await invoke("drop", { ref }, z.null(), signal); },
    /** 清理不再有目录引用的旧版本。 */
    prune: (keep, signal) => invoke("prune", { keep }, z.number().int().nonnegative(), signal),
  };
}

/** 区分运行时有意返回的简短反馈与不可直接展示的连接或协议错误。 */
class RuntimeFault extends Error {}
