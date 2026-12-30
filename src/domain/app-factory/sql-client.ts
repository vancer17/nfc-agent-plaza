/**
 * 应用工厂的经营端项目接口。新旧应用共用目录，业务页面另由同源受限网关提供。
 * 请求中只引用已选择的经营门店、应用编号和当前修订号。
 */
import type { SqlApp, SqlOperation, SqlSummary } from "./sql-model";

/** 允许按当前部署与门店独立控制两种新建能力。 */
export type ProjectList = { apps: SqlSummary[]; create: boolean; legacy: boolean };

/** 用户一次提交的材料，请求号在同一内容的断线重试间保持不变。 */
export type ProjectRequest = { prompt: string; files: File[]; requestId: string };

/** 当前门店共享的项目操作。 */
export type Projects = ReturnType<typeof projectsApi>;

/** 所有门店只调用目录；具体应用在进入对应单店后重新鉴权。 */
export function projectsApi(shopId: string | null) {
  /** 不缓存经营数据。打断页面读取不会撤销已经受理的任务。 */
  async function request<T>(id?: string, body?: object, signal?: AbortSignal): Promise<T> {
    const query = new URLSearchParams(shopId ? {shop:shopId} : {scope:"all"});
    if (id) query.set("id", id);
    const form = body instanceof FormData;
    const timeout = AbortSignal.timeout(body ? 120_000 : 15_000);
    const response = await fetch("/api/merchant/app-factory/projects?" + query, {
      method: body ? "POST" : "GET", cache:"no-store",
      headers: body && !form ? {"Content-Type":"application/json"} : undefined,
      body: form ? body : body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("无法访问应用工厂，请确认已登录。");
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || "未确认操作结果，请刷新后核对。");
    return value;
  }

  return {
    /** 仅查询范围内的经营者自建应用。 */
    list(signal?: AbortSignal): Promise<ProjectList> { return request(undefined, undefined, signal); },
    /** 每次进入深链、恢复任务均由后端重新确定项目权限。 */
    get(id: string, signal?: AbortSignal): Promise<SqlApp> { return request(id, undefined, signal); },
    /** 创建和续改均可携带多个附件，续改要确认所见草稿版本。 */
    submit({ prompt, files, requestId }: ProjectRequest, app?: SqlApp): Promise<SqlApp> {
      const form = new FormData();
      form.set("prompt", prompt);
      form.set("requestId", requestId);
      if (app) form.set("revision", String(app.revision));
      for (const file of files) form.append("file", file);
      return request(app?.id, form);
    },
    /** 版本切换和变更必须与页面上显示的版本一致。 */
    run(app: SqlApp, action: SqlOperation, title?: string): Promise<SqlApp> {
      return request(app.id, {action, revision:app.revision, title});
    },
  };
}
