/** 部署与 Node 启动共用的私有文件契约。值为原始单行文本，不执行命令或变量替换。 */
import { lstatSync, readFileSync } from "node:fs";

/** 执行进程只接收服务身份和专属模型密钥。 */
export const workerKeys = ["B1_WORKER_TOKEN", "B1_RESPONSES_API_KEY"];

/** 工作台业务使用的外部凭据。 */
const businessKeys = [
  "ALIBABA_API_KEY", "B1_BAIDU_MAP_AK", "B1_BAIDU_SERVER_AK", "B1_AMAP_WEB_KEY", "B1_TENCENT_MAP_KEY",
  "B1_VISION_API_KEY", "B2_LLM_API_KEY", "A5_API_KEY",
];

/** 运维输入只允许已有业务消费者的字段。 */
export const externalKeys = [...businessKeys, ...workerKeys];

/** 工作台可访问调度身份与普通账号，不能读取执行模型、初始化或数据库口令。 */
export const webKeys = [...businessKeys, "B1_WORKER_TOKEN", "A2_LIANJING_USERNAME", "A2_LIANJING_PASSWORD"];

/** 根据调用者的字段清单解析单行秘密。对外只报告位置，避免泄露错误行中的值。 */
export function readSecrets(file: string, allowed: readonly string[]): Record<string, string> {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
    throw new Error("私密文件须属于运行用户且仅限本人读写");
  }
  const result: Record<string, string> = {};
  for (const [index, line] of readFileSync(file, "utf8").split(/\r?\n/).entries()) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq);
    if (eq < 1 || !allowed.includes(key) || Object.hasOwn(result, key) || /[\r\0]/.test(line)) {
      throw new Error(`私密文件第 ${index+1} 行无效或字段重复`);
    }
    result[key] = line.slice(eq+1).trim();
  }
  return result;
}

/** 必填凭据在启动或部署时校验，不在用户首次生成时才发现模板尚未替换。 */
export function requireSecret(values: Record<string, string>, name: string): string {
  const value = values[name];
  if (!value || /^(?:<.*>|replace[-_]|change[-_]?me|your[-_]|\$\{|example|placeholder|['"])/i.test(value)) {
    throw new Error(`未配置有效的 ${name}`);
  }
  return value;
}
