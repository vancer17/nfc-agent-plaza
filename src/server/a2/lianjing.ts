/** 连镜营销工作室 HTTP 接入，支持文字创作和多图参考。 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { getA2LianjingConfig } from "@/config/runtime";

export type ReferenceRole = "subject" | "environment" | "storefront";
export interface PhotoRef { path: string; role: ReferenceRole; name: string }
export interface LianjingConfig { base: string; username: string; password: string; video: string; vision: string }
export type LianjingProjectRequest = ReturnType<LianjingClient["projectRequest"]>;

/** 配置文件仅供服务器读取；项目环境变量优先于部署服务账户文件。 */
export function lianjingConfig(): LianjingConfig {
  try {
    const config = getA2LianjingConfig();
    if (config) return config;
  } catch { throw new GenerationNotReady("configuration"); }
  throw new GenerationNotReady("configuration");
}

/** 连镜已脱敏的错误，按协议状态区分明确拒绝和暂时不可用。 */
export class LianjingError extends Error {
  /** 错误类别独立于展示文案。 */
  constructor(message: string, readonly transient = false, readonly authentication = false) { super(message); }
}

/** 上游明确以鉴权或限流为由拒绝，区别于已发出请求却丢失回执。 */
export class LianjingRejection extends LianjingError {}

/** 服务依赖故障。仅经营端展示原因，存量任务可以从原阶段恢复。 */
export class GenerationNotReady extends LianjingError {
  /** 按已验证的本地故障类别给出处理建议，禁止复述上游响应。 */
  constructor(readonly reason: "configuration" | "connection" | "version" | "models" | "authentication" | "account") {
    super({
      /** 环境凭据缺失或无法读取。 */
      configuration: "出片服务尚未配置，请联系运维人员检查连镜地址和服务账号。",
      /** 网络不可用或协议异常。 */
      connection: "出片服务暂不可用，请检查连镜服务和网络连接。",
      /** 不支持安全建单。 */
      version: "当前连镜版本不支持无图创作或幂等建单，请联系运维人员升级。",
      /** 服务账号必须能直接使用指定的视觉和视频模型。 */
      models: "出片模型尚未就绪，请联系运维人员核对连镜模型名称、能力和账号权限。",
      /** 连镜业务凭据失效。 */
      authentication: "出片服务认证失败，请联系运维人员检查连镜账号和权限。",
      /** 已有项目不允许切换上游经营身份。 */
      account: "连镜账号已变更，请恢复原账号后继续。",
    }[reason], true);
  }
}

// 与连镜营销工作室的安全文案对齐。视频供应商可能返回原始响应，不能直接写入顾客的失败记录。
const messages = {
  connection: "AI 生成服务连接异常，请稍后重试",
  config: "AI 生成服务配置异常，请联系商家",
  balance: "AI 生成服务额度不足，请联系商家",
  busy: "AI 生成服务繁忙，请稍后重试",
  facts: "参考素材分析失败，请更换素材后重试",
  plan: "分镜规划失败，请调整拍摄想法后重试",
  video: "视频生成失败，请稍后重试",
};

/** 规划和视频已进入失败终态，不自动重复发起生成。只根据上游信息选取本地文案。 */
export function modelProblem(stage: "facts" | "plan" | "video", ...errors: (string | null | undefined)[]): string {
  for (const detail of errors) {
    if (!detail) continue;
    const safe = Object.values(messages).find(message => message === detail.trim());
    if (safe) return safe;
    if (/目标地址不允许访问|dial tcp|connection refused|no such host|i\/o timeout/i.test(detail)) return messages.connection;
    if (/InvalidApiKey|Invalid API[- ]key|鉴权失败/i.test(detail)) return messages.config;
    if (/Arrearage|overdue payment|Insufficient[_ ]?(balance|quota)|余额不足|额度不足|积分不足|欠费/i.test(detail)) return messages.balance;
    if (/Throttling|rate limit|平台繁忙|服务繁忙|文本模型暂时不可用/i.test(detail)) return messages.busy;
    if (/DataInspectionFailed|inappropriate content|未通过审核|审核未通过/i.test(detail))
      return "内容未通过审核，请调整拍摄想法或参考素材后重试";
    if (stage === "video" && detail === "提交结果未知，积分已退回") return "视频提交结果未确认，请联系商家核对任务";
  }
  return messages[stage];
}

/** HTTP 错误优先使用连镜业务码。代理返回 HTML 时仍按 HTTP 状态判断是否可重试。 */
function requestError(status: number, code?: number): LianjingError {
  if (status === 401 || status === 403 || code === 20003) return new LianjingRejection(messages.config, false, true);
  if ([40003, 40013, 50015, 68003, 68004].includes(code ?? 0)) return new LianjingError(messages.config);
  if (status === 402 || code === 40001 || code === 40015) return new LianjingError(messages.balance);
  if (status === 429 || code === 10005 || code === 40002) return new LianjingRejection(messages.busy, true);
  if (status === 413 || code === 40009) return new LianjingError("素材过大，请换用较小的照片后重试");
  if (code === 40007 || code === 40008 || code === 68002) return new LianjingError("参考素材不可用，请重新选择照片");
  if (code === 68008) return new LianjingError("分镜内容过长，请精简后重试");
  if (status === 408 || status >= 500) return new LianjingError(messages.connection, true);
  return new LianjingError("出片请求未完成，请联系商家核对生成服务");
}

let session: { token: string; until: number; key: string } | undefined;
/** 每进程只保留当前服务的一次探测，既不缓存顾客请求，也不持有素材。 */
interface Capabilities { visitText: boolean; idempotency: boolean }
let probe: { key: string; until: number; result: Promise<Capabilities> } | undefined;
const projectSchema = z.object({
  id: z.string().min(1),
  rounds: z.array(z.object({
    status: z.string(), error: z.string().nullish(),
    steps: z.array(z.object({ step: z.string().optional(), status: z.string().optional(), error: z.string().nullish() })).nullish(),
    scripts: z.array(z.object({
      id: z.string().min(1), title: z.string(), status: z.string(), error: z.string().nullish(),
      takes: z.array(z.object({
        status: z.string(), error_message: z.string().nullish(),
        outputs: z.array(z.object({ asset_id: z.number().int().positive().optional(), media_type: z.string().optional() })).nullish(),
      })).nullish(),
    })).nullish(),
  })).min(1),
});
const envelope = z.object({ code: z.number().int(), data: z.unknown().optional() });

/** 按当前账号可见的别名和能力核验模型。报价可能自动换用其他模型，不能代替此检查。 */
function requireGenerationModels(data: unknown, config: LianjingConfig): void {
  const models = z.array(z.unknown()).safeParse(data);
  if (!models.success) throw new GenerationNotReady("models");
  const agent = z.object({
    key: z.literal(config.vision), kind: z.literal("agent"), capabilities: z.object({vision: z.literal(true)}),
  });
  const video = z.object({
    key: z.literal(config.video), kind: z.literal("video"), capabilities: z.object({ops: z.array(z.string())}),
  });
  const hasAgent = models.data.some(/** 忽略同账号的其他模型。 */ (model: unknown): boolean => agent.safeParse(model).success);
  const hasVideo = models.data.some(/** 既要支持纯文字创作，又要支持参考图创作。 */ (model: unknown): boolean => {
    const ops = video.safeParse(model).data?.capabilities.ops;
    return !!ops && ops.includes("omni") && ops.includes("t2v");
  });
  if (!hasAgent || !hasVideo) throw new GenerationNotReady("models");
}

/** 业务端只连部署配置里的工作室；不接受网页传来的远程 URL 或上游项目 ID。 */
export class LianjingClient {
  constructor(readonly config: LianjingConfig) {}

  /** 普通请求各自限时，探测登录和能力查询共享同一个总截止时间。 */
  private async fetch(path: string, init: RequestInit, signal = AbortSignal.timeout(25_000)): Promise<Response> {
    try {
      return await fetch(this.config.base + path, { ...init, cache: "no-store", redirect: "error", signal });
    } catch { throw new LianjingError(messages.connection, true); }
  }

  private async decode(response: Response): Promise<unknown> {
    const parsed = envelope.safeParse(await response.json().catch(() => null));
    if (!response.ok) throw requestError(response.status, parsed.data?.code);
    if (!parsed.success) throw new LianjingError("生成服务响应异常，请稍后重试", true);
    if (parsed.data.code !== 0) throw requestError(response.status, parsed.data.code);
    return parsed.data.data;
  }

  /** 配置轮换时旧令牌和旧探测均失效，不改变持久化项目的账号标识。 */
  private get credentialKey(): string {
    return createHash("sha256").update(JSON.stringify(this.config)).digest("hex");
  }

  /** 仅复用同一份配置签发且尚未临近过期的服务令牌。 */
  private async token(signal?: AbortSignal): Promise<string> {
    const { username, password } = this.config;
    const key = this.credentialKey;
    if (session && session.key === key && Date.now() < session.until) return session.token;
    const response = await this.fetch("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) }, signal);
    const auth = z.object({ token: z.string().min(1), expire_at: z.number() }).parse(await this.decode(response));
    session = { token: auth.token, until: auth.expire_at * 1000 - 60_000, key };
    return session.token;
  }

  /** 使用服务账号发起授权请求；明确拒绝时至多刷新一次令牌。 */
  private async authorized(path: string, method: string, body?: BodyInit, json = false, signal?: AbortSignal): Promise<Response> {
    /** 共享探测截止时间，避免刷新令牌时延长超时。 */
    const send = async (): Promise<Response> => this.fetch(path, { method, headers: { Authorization: "Bearer " + await this.token(signal), ...(json ? { "Content-Type": "application/json" } : {}) }, body }, signal);
    let response = await send();
    if (response.status === 401) { session = undefined; response = await send(); }
    return response;
  }

  private async json(path: string, method = "GET", body?: unknown): Promise<unknown> {
    return this.decode(await this.authorized(path, method, body === undefined ? undefined : JSON.stringify(body), body !== undefined));
  }

  async upload(ref: PhotoRef): Promise<number> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(await readFile(ref.path))], { type: "image/webp" }), "reference.webp");
    return z.object({ id: z.number().int().positive().safe(), kind: z.literal("image") })
      .parse(await this.decode(await this.authorized("/assets", "POST", form))).id;
  }

  /** 只检查服务登录及工作室能力，不传顾客内容，也不创建项目。 */
  private async inspectCapabilities(): Promise<Capabilities> {
    const signal = AbortSignal.timeout(4000);
    const result = await this.authorized("/marketing/options", "GET", undefined, false, signal);
    const data = z.object({ visit_text:z.boolean().optional(), project_idempotency:z.boolean().optional() })
      .parse(await this.decode(result));
    if (data.visit_text && data.project_idempotency) {
      const models = await this.authorized("/models", "GET", undefined, false, signal);
      requireGenerationModels(await this.decode(models), this.config);
    }
    return { visitText: !!data.visit_text, idempotency: !!data.project_idempotency };
  }

  /** 同配置共享正在进行的探测。通过时缓存十五秒，不可用时三秒后允许复查。 */
  capabilities(): Promise<Capabilities> {
    const key = this.credentialKey;
    if (probe?.key === key && Date.now() < probe.until) return probe.result;
    const result = this.inspectCapabilities();
    const current = { key, until: Infinity, result };
    probe = current;
    void result.then(
      /** 旧版本可能正在重启升级，缩短失败缓存。 */
      (value: Capabilities): void => { current.until = Date.now() + (value.visitText && value.idempotency ? 15000 : 3000); },
      /** 故障期间仍限制探测频率。 */
      (): void => { current.until = Date.now() + 3000; },
    );
    return result;
  }

  /** 所有新任务必须支持纯文字与幂等建单，旧版已发出的请求只走对账。 */
  async requireReady(): Promise<void> {
    let capabilities: Capabilities;
    try { capabilities = await this.capabilities(); }
    catch (error) {
      if (error instanceof GenerationNotReady) throw error;
      throw new GenerationNotReady(error instanceof LianjingError && error.authentication
        ? "authentication" : "connection");
    }
    if (!capabilities.visitText || !capabilities.idempotency) throw new GenerationNotReady("version");
  }

  get account() {
    return createHash("sha256").update(JSON.stringify([this.config.base,this.config.username])).digest("hex");
  }

  projectRequest(ids: number[], refs: PhotoRef[], description: string, requestKey?: string) {
    return {
      idempotency_key: requestKey,
      product_asset_ids: ids,
      settings: {
        creative_mode: "visit_diary", reference_roles: refs.map(ref => ref.role),
        description, platform: "generic", language: "zh", auto_count: 1, angles: [],
        video_model: this.config.video, text_model: this.config.vision,
        params: { duration: 12, resolution: "720P", aspect_ratio: "9:16", generate_audio: true },
      },
    };
  }

  async create(body: LianjingProjectRequest) {
    const result = z.object({ id:z.string().min(1) }).safeParse(await this.json("/marketing-projects", "POST", body));
    if (!result.success) throw new LianjingError("未收到连镜项目编号，正在核对提交结果。", true);
    return result.data.id;
  }

  /** 上传图在连镜按次取得独立 ID，可据此对账，避免重发结果不确定的付费规划。 */
  async findProjectForUploads(uploads: number[], created: string): Promise<string | null> {
    if (!uploads.length) return null;
    const pageSchema = z.object({ list: z.array(z.object({ id:z.string(), updated_at:z.string() })).nullish(), total:z.number() });
    const detailSchema = z.object({ product_assets:z.array(z.object({ id:z.number() })) });
    const cutoff = Date.parse(created) - 60_000;
    for (let page=1; ; page++) {
      const listing = pageSchema.parse(await this.json("/marketing-projects?page_size=50&page=" + page));
      const rows = listing.list ?? [];
      for (const item of rows) {
        if (Date.parse(item.updated_at) < cutoff) return null;
        const detail = detailSchema.parse(await this.json("/marketing-projects/" + encodeURIComponent(item.id)));
        if (detail.product_assets.length === uploads.length && detail.product_assets.every((a,i)=>a.id === uploads[i])) return item.id;
      }
      if (!rows.length || page*50 >= listing.total) return null;
    }
  }

  async project(id: string) { return projectSchema.parse(await this.json("/marketing-projects/" + encodeURIComponent(id))); }
  async prompt(script: string) {
    return z.object({ format: z.enum(["generic", "h3", "seedance"]), prompt: z.string().min(1) })
      .parse(await this.json("/marketing-scripts/" + encodeURIComponent(script) + "/prompt"));
  }
  async edit(script: string, format: string, prompt: string) {
    await this.json("/marketing-scripts/" + encodeURIComponent(script) + "/prompt", "PUT", { format, prompt });
  }
  async render(script: string, requestKey: string) {
    await this.json("/marketing-scripts/" + encodeURIComponent(script) + "/render", "POST", { idempotency_key: requestKey });
  }
  async download(id: number): Promise<Response> {
    const response = await this.authorized("/assets/" + id + "/download", "GET");
    if (!response.ok) throw new LianjingError("连镜成片尚未能下载。", response.status === 429 || response.status >= 500);
    return response;
  }
}
