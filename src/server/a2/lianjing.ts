/** 连镜营销工作室 HTTP 接入，支持文字创作和多图参考。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { A2Error } from "./http";

export type ReferenceRole = "subject" | "environment" | "storefront";
export interface PhotoRef { path: string; role: ReferenceRole; name: string }
export interface LianjingConfig { base: string; username: string; password: string; video: string; vision: string }
export type LianjingProjectRequest = ReturnType<LianjingClient["projectRequest"]>;

/** 配置文件仅供服务器读取；项目环境变量优先于部署服务账户文件。 */
export function lianjingConfig(): LianjingConfig {
  let env: Record<string, string | undefined> = {};
  try {
    env = parseEnv(readFileSync(/*turbopackIgnore: true*/ process.env.A2_LIANJING_ENV_FILE || join(homedir(), ".config/nfc-agent-plaza/lianjing.env"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new A2Error(503, "无法读取连镜服务端配置，请联系门店。");
  }
  const value = (name: string) => process.env[name] || env[name] || "";
  const base = value("A2_LIANJING_BASE_URL").replace(/\/+$/, "");
  const username = value("A2_LIANJING_USERNAME");
  const password = value("A2_LIANJING_PASSWORD");
  if (!base || !username || !password) throw new A2Error(503, "门店的视频生成服务尚未配置，请联系经营者开通连镜。");
  return { base, username, password, video: value("A2_LIANJING_VIDEO_MODEL") || "wan3.0-video", vision: value("A2_LIANJING_TEXT_MODEL") || "a2-vision" };
}

export class LianjingError extends Error {
  constructor(message: string, readonly transient = false) { super(message); }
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
  if (status === 401 || status === 403 || [20003, 40003, 40013, 50015, 68003, 68004].includes(code ?? 0))
    return new LianjingError(messages.config);
  if (status === 402 || code === 40001 || code === 40015) return new LianjingError(messages.balance);
  if (status === 429 || code === 10005 || code === 40002) return new LianjingError(messages.busy, true);
  if (status === 413 || code === 40009) return new LianjingError("素材过大，请换用较小的照片后重试");
  if (code === 40007 || code === 40008 || code === 68002) return new LianjingError("参考素材不可用，请重新选择照片");
  if (code === 68008) return new LianjingError("分镜内容过长，请精简后重试");
  if (status === 408 || status >= 500) return new LianjingError(messages.connection, true);
  return new LianjingError("出片请求未完成，请联系商家核对生成服务");
}

let session: { token: string; until: number; base: string; username: string } | undefined;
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

/** 业务端只连部署配置里的工作室；不接受网页传来的远程 URL 或上游项目 ID。 */
export class LianjingClient {
  constructor(readonly config: LianjingConfig) {}

  private async fetch(path: string, init: RequestInit, timeout = 25_000): Promise<Response> {
    try {
      return await fetch(this.config.base + path, { ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeout) });
    } catch { throw new LianjingError(messages.connection, true); }
  }

  private async decode(response: Response): Promise<unknown> {
    const parsed = envelope.safeParse(await response.json().catch(() => null));
    if (!response.ok) throw requestError(response.status, parsed.data?.code);
    if (!parsed.success) throw new LianjingError("生成服务响应异常，请稍后重试", true);
    if (parsed.data.code !== 0) throw requestError(response.status, parsed.data.code);
    return parsed.data.data;
  }

  private async token(): Promise<string> {
    const { base, username, password } = this.config;
    if (session && session.base === base && session.username === username && Date.now() < session.until) return session.token;
    const response = await this.fetch("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    const auth = z.object({ token: z.string().min(1), expire_at: z.number() }).parse(await this.decode(response));
    session = { token: auth.token, until: auth.expire_at * 1000 - 60_000, base, username };
    return session.token;
  }

  private async authorized(path: string, method: string, body?: BodyInit, json = false): Promise<Response> {
    const send = async () => this.fetch(path, { method, headers: { Authorization: "Bearer " + await this.token(), ...(json ? { "Content-Type": "application/json" } : {}) }, body });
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

  /** 旧版会静默丢弃未知的幂等键。先核实服务能力，避免超时后重复建单。 */
  async capabilities() {
    const data = z.object({ visit_text:z.boolean().optional(), project_idempotency:z.boolean().optional() })
      .parse(await this.json("/marketing/options"));
    return { visitText: !!data.visit_text, idempotency: !!data.project_idempotency };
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
