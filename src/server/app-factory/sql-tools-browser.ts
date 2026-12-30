/**
 * 工厂试用页的真实浏览器桥接。浏览器容器只收到一份净化后的页面和操作，
 * 表单与跳转由此处重新校验并绑定到本轮临时版本。读取和提交都不向外部网络发请求。
 */
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { localPath, pageOutput, type BrowserInput, type BrowserOutput } from "../../../scripts/app-factory/check.ts";
import { factoryBrowserSocket } from "../../config/factory-browser.ts";
import { RequestError } from "../request.ts";
import { sqlPage } from "./sql-html.ts";
import type { SqlRuntime } from "./sql-runtime.ts";

/** 每次检查独占连接，限制超时和返回大小。浏览器异常不得被报告为页面检查成功。 */
export async function exercise(input: BrowserInput, abort: AbortSignal): Promise<BrowserOutput> {
  const socketPath = factoryBrowserSocket();
  if (!socketPath) throw new RequestError(503, "尚未配置应用试用浏览器。");
  const signal = AbortSignal.any([abort, AbortSignal.timeout(22000)]);
  try {
    for (let retry = 0; retry < 8; retry++) {
      const bytes = await new Promise<Buffer | null>(
        /** 以独立请求取得无网络容器内的原生渲染结果。 */
        (resolve, reject): void => {
          const req = request({ socketPath, signal, method: "POST", path: "/inspect", agent: false },
            /** 对进程传回的数据设置上限，避免异常响应占用工作台内存。 */
            (response): void => {
              const chunks: Buffer[] = [];
              let size = 0;
              response.on("error", reject);
              response.on("data",
                /** 按实际收到的字节计费，拒绝超量数据。 */
                (chunk: Buffer): void => {
                  if ((size += chunk.length) > 128 * 1024) response.destroy(new Error("浏览器响应超限"));
                  else chunks.push(chunk);
                },
              );
              response.on("end",
                /** 只接收成功完成的浏览器检查。 */
                (): void => {
                  if (response.statusCode === 503) resolve(null);
                  else if (response.statusCode === 200) resolve(Buffer.concat(chunks));
                  else reject(new Error("试用浏览器未就绪"));
                },
              );
            },
          );
          req.on("error", reject);
          req.end(JSON.stringify(input));
        },
      );
      if (bytes !== null) return pageOutput.parse(JSON.parse(bytes.toString("utf8")));
      // 仅渲染槽忙时重试。此处还没有提交任何业务请求。
      await delay(300 + retry * 80, undefined, { signal });
    }
    throw new Error("浏览器正忙");
  } catch {
    abort.throwIfAborted();
    throw new RequestError(503, "试用浏览器暂时不可用，请稍后重试。");
  }
}

/** 表单回执只描述浏览器实际执行结果，写入后再用独立试验库读回。 */
export type TrialReport = Omit<BrowserOutput, "submission"> & { path: string; posted: boolean; action?: string; status: number };

/** 仅检查 SQLPage 渲染后的提示标题。避免把列表、说明文字或表单选项误作操作结果。 */
function conflictingAlerts(html: string): boolean {
  let positive = false, negative = false;
  for (const [, title] of html.matchAll(/<h4 class="alert-title">([^<]*)<\/h4>/g)) {
    if (/失败|不足|不能|无法|冲突|不可|未能|未成功|已被占用/.test(title)) negative = true;
    else if (/成功|已完成|已保存|已记录/.test(title)) positive = true;
  }
  return positive && negative;
}

/** 对一个表单至多提交一次。跳转最多跟随四次，重定向后的页面继续做同源路径校验。 */
export async function trial(runtime: SqlRuntime, ref: string, op: Omit<BrowserInput, "html">,
  signal: AbortSignal, authorize: () => void): Promise<TrialReport> {
  let req: NonNullable<BrowserOutput["submission"]> = { path: op.path, method: "GET" };
  let posted = false, submitted = false, action: string | undefined;
  for (let count = 0; count < 6; count++) {
    signal.throwIfAborted();
    authorize();
    const result = await sqlPage(runtime, ref, req, "", "", signal);
    if (result.location) {
      req = { path: localPath.parse(result.location.split("#")[0]), method: "GET" };
      continue;
    }
    const { submission, ...snapshot } = await exercise({
      html: result.body, path: req.path, mobile: op.mobile,
      form: submitted ? undefined : op.form, fields: submitted ? undefined : op.fields,
    }, signal);
    if (posted && conflictingAlerts(result.body)) {
      snapshot.failure = "同次提交出现互斥的成功和失败提示。请检查条件写入、流水和实际变化，并仅返回一个明确结果。";
    }
    if (result.status >= 400 || snapshot.failure || !submission || submitted || !op.form) {
      if (result.status >= 400 && !snapshot.failure) snapshot.failure = "页面响应异常，请检查 SQL 或业务规则。";
      return { path: req.path, posted, action, status: result.status, ...snapshot };
    }
    req = submission;
    submitted = true;
    posted = req.method === "POST";
    if (posted) action = req.path.split("?")[0];
  }
  throw new RequestError(422, "页面跳转次数过多。");
}
