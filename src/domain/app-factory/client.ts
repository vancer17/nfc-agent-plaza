/** 工厂浏览器端请求。只传递工作台资源标识和意图，不携带任何上游服务凭据。 */
import { createAnonymousId } from "@/lib/anonymous-id";
import type { FactoryApp, FactoryOperation, FactoryRow, FactorySpec } from "./model";

/** 以所在页面的门店范围发起请求。所有门店只允许访问目录。 */
export function factoryApi(shopId: string | null) {
  /** 接受同源接口返回的数据，拒绝跳转登录页和网关错误。 */
  async function call<T>(params: Record<string, string>, body?: FormData | object, signal?: AbortSignal): Promise<T> {
    const query = new URLSearchParams(params);
    if (shopId) query.set("shop", shopId);
    else query.set("scope", "all");
    const form = body instanceof FormData;
    const timeout = AbortSignal.timeout(190_000);
    const response = await fetch("/api/merchant/app-factory?" + query, {
      cache: "no-store", method: body ? "POST" : "GET",
      headers: body && !form ? { "Content-Type": "application/json" } : undefined,
      body: form ? body : body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("应用工厂暂时无法连接，请稍后重试。");
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "操作失败，请刷新后重试。");
    return result;
  }
  return {
    /** 当前门店范围的应用目录。 */
    list(): Promise<FactoryApp[]> { return call({}); },
    /** 按应用刷新任务或版本状态。 */
    get(id: string): Promise<FactoryApp> { return call({ id }); },
    /** 首次需求识别，不自动写入应用或客资。 */
    plan(prompt: string, file?: File): Promise<FactorySpec> {
      const form = new FormData();
      form.set("prompt", prompt);
      if (file) form.set("file", file);
      return call({}, form);
    },
    /** 商户核对后创建草稿，服务端生成应用编号。 */
    create(spec: FactorySpec, prompt: string): Promise<FactoryApp> {
      return call({}, { action: "create", spec, prompt, requestId: createAnonymousId() });
    },
    /** 每次修改均携带当前读到的版本号，防止另一个标签页覆盖。 */
    run(app: FactoryApp, action: FactoryOperation, prompt?: string): Promise<FactoryApp> {
      return call({ id: app.id }, { action, revision: app.revision, prompt });
    },
    /** 分页读取样例或正式数据。 */
    rows(id: string, live: boolean, page: number, signal?: AbortSignal): Promise<{ rows: FactoryRow[]; total: number }> {
      return call({ id, space: live ? "live" : "draft", page: String(page) }, undefined, signal);
    },
    /** 新建或编辑一笔业务单据。 */
    save(app: FactoryApp, live: boolean, values: Record<string, string>, rowId?: number): Promise<FactoryRow> {
      return call({ id: app.id }, { action: "save", revision: app.revision, live, values, rowId });
    },
  };
}
