/** 部署入口。使用工作台同一份运行配置契约，按消费者派生受限文件，绝不输出原始配置。 */
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { loadB2Instructions } from "../../src/server/b2/instructions.ts";
import { parse as parseYaml } from "yaml";
import { z, ZodError } from "zod";
import { b1WorkerTokenSchema, getServerRuntimeConfig, plazaConfigFileSchema, readConfigFile } from "../../src/config/runtime.ts";
import { readSecrets, requireSecret, externalKeys, webKeys } from "./secrets.mts";

const output = process.env.PLAZA_GENERATED || "/var/lib/plaza/generated";
const internal = process.env.PLAZA_PRIVATE_STATE || "/var/lib/plaza/private";
const secrets = process.env.PLAZA_SECRET_ENV_FILE || "/run/secrets/plaza.env";

/** 只允许经营诊断的专有字段。共用的图文识别模型 ai.b1Vision 仍由站点管理。 */
const b1FileSchema = z.strictObject({
  b1: plazaConfigFileSchema.shape.b1,
  ai: plazaConfigFileSchema.shape.ai.unwrap().pick({ b1: true }).optional(),
});

/** 仅在发布时合成 Web 私有配置，监控服务始终读取未合并的站点文件。 */
function webConfig(sitePath: string): ReturnType<typeof readConfigFile> {
  const site = readConfigFile();
  if (Object.keys(site.b1).length || Object.keys(site.ai.b1).length) {
    throw new Error("请将 plaza.yaml 的 b1 和 ai.b1 移到同目录的 b1.yaml");
  }
  const path = join(dirname(sitePath), "b1.yaml");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return site;
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65536) {
    throw new Error("b1.yaml 必须由部署用户独占，权限 0600，大小不超过 64 KiB");
  }
  const policy = b1FileSchema.parse(parseYaml(readFileSync(path, "utf8")));
  return { ...site, b1: policy.b1, ai: { ...site.ai, ...policy.ai } };
}

/** 重复部署也收紧旧文件权限，检查和改权使用同一文件描述符，避免操作链接指向的其他文件。 */
function emit(path: string, body: string): void {
  if (existsSync(path)) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) {
        throw new Error("派生配置必须是运行用户独占的普通文件");
      }
      if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
      if (readFileSync(fd, "utf8") === body) return;
    } finally { closeSync(fd); }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  writeFileSync(temp, body, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}

/** 写入只供一个角色挂载的原始 env，不按 shell 模式转义。 */
function envBody(values: Record<string, string>): string {
  let result = "";
  for (const [name, value] of Object.entries(values)) {
    if (/[\n\r\0]/.test(value)) throw new Error(`${name} 不允许换行`);
    result += name + "=" + value + "\n";
  }
  return result;
}

/** 已有数据库必须配套恢复原密钥，升级与重复执行不触发轮换。 */
function credentials(existing: boolean): Record<string,string> {
  const file = join(internal, "credentials.env");
  const names = ["POSTGRES_PASSWORD","LIANJING_DB_PASSWORD","APP_JWT_SECRET","APP_AI_SECRET_KEY",
    "APP_BOOTSTRAP_SECRET","A2_LIANJING_ADMIN_PASSWORD","A2_LIANJING_PASSWORD"];
  if (existsSync(file)) {
    const saved = readSecrets(file, names);
    for (const name of names) {
      const value = requireSecret(saved, name);
      // 原生部署的两个连镜账号使用 24 字节十六进制口令，迁移时保留原值。
      const account = name === "A2_LIANJING_ADMIN_PASSWORD" || name === "A2_LIANJING_PASSWORD";
      if (!/^[a-f0-9]{64}$/.test(value) && !(account && /^[a-f0-9]{48}$/i.test(value))) {
        throw new Error(`内部凭据 ${name} 不完整，请恢复备份`);
      }
    }
    return saved;
  }
  if (existing) throw new Error("连镜数据库已存在，缺少原始 credentials.env，拒绝重建密钥");
  const values: Record<string,string> = {};
  for (const name of names) values[name] = randomBytes(32).toString("hex");
  mkdirSync(internal, { recursive: true, mode: 0o700 });
  writeFileSync(file, envBody(values), { mode: 0o600, flag: "wx" });
  return values;
}

/** 百炼凭据的允许范围和可进行模型目录查询的端点共用同一判断。 */
function isAlibabaEndpoint(url: string, video: boolean = false): boolean {
  const target = new URL(url);
  return target.protocol === "https:" && !target.username && !target.password && !target.port && !target.search &&
    !target.hash && /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(target.hostname) &&
    target.pathname.replace(/\/$/,"") === (video ? "" : "/compatible-mode/v1");
}

/** 同一个百炼密钥只投递给受支持的供应商端点。 */
function validateEndpoint(url: string, video: boolean = false): void {
  if (!isAlibabaEndpoint(url, video)) {
    throw new Error("百炼地址或路径无效，请核对服务区域和模型端点");
  }
}

/** 只做鉴权与模型目录查询，不创建评价、视频或供应商订单。 */
async function checkAlibaba(key: string, baseUrl: string, models: Partial<Record<"A1" | "B2", string>>): Promise<void> {
  const reply = await fetch(baseUrl.replace(/\/$/,"") + "/models", {
    headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!reply.ok) throw new Error("百炼模型目录查询失败，HTTP " + reply.status);
  const result: unknown = await reply.json();
  if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data)) {
    throw new Error("百炼模型目录格式无效");
  }
  for (const [service, model] of Object.entries(models)) {
    const found = result.data.some(/** 只核对服务实际选用的模型 ID。 */ (item: unknown): boolean =>
      !!item && typeof item === "object" && "id" in item && item.id === model);
    if (!found) throw new Error(`百炼目录中未找到 ${service} 模型，请核对区域和授权`);
    console.info(`${service} 已通过鉴权和模型目录检查，未发起生成`);
  }
}

/** 预检与正式渲染走同一条路径。检查模式不写文件，不创建账号或密钥。 */
async function configure(): Promise<void> {
  if (!process.env.PLAZA_CONFIG_FILE) throw new Error("必须挂载 plaza.yaml");
  const config = webConfig(process.env.PLAZA_CONFIG_FILE);
  if (Object.keys(config.storage).length || config.monitor.privateConfigPath) {
    throw new Error("容器路径由 Compose 提供，请移除 storage 及 monitor.privateConfigPath");
  }
  if (!config.monitor.site) throw new Error("缺少 monitor.site");
  for (const guide of ["initial.md", "SKILL.md"]) {
    if (!readFileSync(join("src/server/a1/review-writing", guide), "utf8").trim()) {
      throw new Error(`到店评价写作指引 ${guide} 为空`);
    }
  }
  await loadB2Instructions();
  const { ai } = getServerRuntimeConfig();
  const a2 = ai.a2Generation;
  if (!a2) throw new Error("缺少 ai.a2Generation");
  const values = readSecrets(secrets, externalKeys);
  const key = requireSecret(values,"ALIBABA_API_KEY");
  validateEndpoint(ai.a1.baseUrl);
  validateEndpoint(ai.a2Edit.baseUrl);
  // 复用同一密钥时，即使显式填在独立字段也不能绕过百炼端点限制。
  const b2Key = values.B2_LLM_API_KEY ? requireSecret(values, "B2_LLM_API_KEY") : key;
  if (b2Key === key) validateEndpoint(ai.b2.baseUrl);
  const endpoint = new URL(ai.b2.baseUrl);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("B2 服务地址应使用 HTTP 或 HTTPS，不能携带凭据、查询参数或片段");
  }
  console.info("B2 回复指引已校验，使用" + (b2Key === key ? "共享百炼凭据" : "独立凭据"));
  if (!values.B1_VISION_API_KEY || values.B1_VISION_API_KEY === key) validateEndpoint(ai.b1Vision.baseUrl);
  validateEndpoint(a2.visionBaseUrl);
  validateEndpoint(a2.videoBaseUrl,true);
  const { execution } = config.b1;
  if (Boolean(execution) !== process.argv.includes("--b1")) throw new Error("b1.execution 与 b1 profile 必须同时启用");
  const worker: Record<string, string> = {};
  if (execution) {
    const token = requireSecret(values, "B1_WORKER_TOKEN");
    const apiKey = requireSecret(values, "B1_RESPONSES_API_KEY");
    if (!b1WorkerTokenSchema.safeParse(token).success) throw new Error("B1_WORKER_TOKEN 格式不正确");
    for (const [name, value] of Object.entries(values)) {
      if (name !== "B1_WORKER_TOKEN" && value === token) throw new Error("B1_WORKER_TOKEN 须独立生成");
    }
    if (apiKey === key) validateEndpoint(execution.baseUrl);
    worker.B1_WORKER_TOKEN = token;
    worker.B1_RESPONSES_API_KEY = apiKey;
  }
  if (process.argv.includes("--online")) {
    if (b2Key === key && ai.b2.baseUrl.replace(/\/$/, "") === ai.a1.baseUrl.replace(/\/$/, "")) {
      await checkAlibaba(key, ai.a1.baseUrl, { A1: ai.a1.model, B2: ai.b2.model });
    } else {
      await checkAlibaba(key, ai.a1.baseUrl, { A1: ai.a1.model });
      if (isAlibabaEndpoint(ai.b2.baseUrl)) await checkAlibaba(b2Key, ai.b2.baseUrl, { B2: ai.b2.model });
      else console.info("B2 使用自定义端点，未查询模型目录，需单独验证工具调用与回复交付");
    }
  }
  const existing = process.argv.includes("--existing");
  if (process.argv.includes("--check")) {
    if (existing) credentials(true);
    console.info("已校验站点配置及生成服务凭据");
    return;
  }
  const persistent = credentials(existing);
  const app = { A2_LIANJING_USERNAME: "nfc_agent_plaza", A2_LIANJING_PASSWORD: persistent.A2_LIANJING_PASSWORD };
  const { APP_AI_SECRET_KEY, APP_BOOTSTRAP_SECRET, APP_JWT_SECRET, POSTGRES_PASSWORD, LIANJING_DB_PASSWORD } = persistent;
  const web: Record<string, string> = { ...app };
  for (const name of webKeys) {
    if (name === "B1_WORKER_TOKEN" && !execution) continue;
    if (values[name]) web[name] = values[name];
  }
  emit(join(output, "web.yaml"), JSON.stringify(config));
  emit(join(output, "web.env"), envBody(web));
  // 关闭执行服务时清空上次派生的文件，旧挂载随服务停止释放。
  const workerEnv = join(output, "b1-worker.env"), workerConfig = join(output, "b1-worker.json");
  if (execution || existsSync(workerEnv)) emit(workerEnv, envBody(worker));
  if (execution || existsSync(workerConfig)) emit(workerConfig, JSON.stringify(execution ?? {}));
  emit(join(output,"postgres.env"), envBody({ POSTGRES_PASSWORD, LIANJING_DB_PASSWORD }));
  emit(join(output,"lianjing-server.env"), envBody({
    APP_DATABASE_DSN: "host=lianjing-db port=5432 user=nfc_lianjing dbname=nfc_lianjing sslmode=disable TimeZone=Asia/Shanghai password=" + LIANJING_DB_PASSWORD,
    APP_JWT_SECRET, APP_AI_SECRET_KEY, APP_BOOTSTRAP_SECRET,
  }));
  emit(join(output,"lianjing-init.env"),envBody({
    ...app, APP_BOOTSTRAP_SECRET, ALIBABA_API_KEY:key, A2_LIANJING_ADMIN_USERNAME:"nfc_operator",
    A2_LIANJING_ADMIN_PASSWORD:persistent.A2_LIANJING_ADMIN_PASSWORD,
  }));
  emit(join(output,"lianjing-check.env"),envBody(app));
  emit(join(output,"lianjing.json"),JSON.stringify(a2));
  console.info("已按服务生成运行配置，未覆盖历史账号与凭据");
}

try {
  await configure();
} catch (error) {
  const paths = error instanceof ZodError ? error.issues.map(
    /** 只使用字段路径，不输出配置内容。 */ issue => issue.path.join(".")).join(", ") : "";
  console.error("部署配置失败", paths || (error instanceof Error && error.constructor === Error
    ? error.message : "请检查配置、私密文件或外部连接"));
  process.exitCode = 1;
}
