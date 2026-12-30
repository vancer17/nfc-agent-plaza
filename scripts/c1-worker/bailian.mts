/** 百炼北京业务空间。仅在工作进程读授权清单，不传送经营或媒体数据，不写入任何云端配置。 */
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { StudioCapabilities } from "../../src/domain/c1/studio.ts";

/** 保持与 Python 端按用途固定的模型一致，不能用相近型号推断已获授权。 */
const models = {
  /** 原创器乐。 */
  music:"happyshrimp-2.0",
  /** 场景音效。 */
  effect:"qwen-audio-3.1-tts-next",
  /** 透明图片和参考图改画。 */
  rgba:"qwen-image-3.5",
  /** 选区改画，须暂存视频。 */
  videoedit:"wan2.7-videoedit",
  /** 讲话分离，须暂存音频。 */
  separation:"qwen-audio-3.1-captioner",
  /** 云端口播转写。 */
  speech:"fun-asr-flash-2026-06-15",
} as const;
const supported = new Set<string>(Object.values(models));

const permissions = z.object({
  success:z.literal(true),
  output:z.object({
    total:z.number().int().nonnegative(),
    permissions:z.array(z.object({model:z.string(),permissions:z.object({inference:z.boolean()})})),
  }),
});

/** 默认空间的授权接口可能返回空集。运维根据控制台核实开通状态后，按业务空间绑定具体型号。 */
function confirmedModels(workspace:string, setting:string): Set<string> {
  const [id, names, ...extra] = setting.trim().split(":");
  if (id !== workspace || !names || extra.length) return new Set();
  const selected = names.split(",").map(/** 忽略逗号两边的空白。 */ name => name.trim());
  if (selected.length > supported.size || selected.some(/** 不接受通配符或未接入的型号。 */ name => !supported.has(name)))
    return new Set();
  return new Set(selected);
}

/** 仅读权限页允许重试。网络抖动和临时限流不立刻撤下已核实的入口，明确拒绝与回执异常立即失败。 */
async function permissionPage(url:string,key:string,stop:AbortSignal):Promise<z.infer<typeof permissions>> {
  for (let attempt=0; ;attempt++) {
    stop.throwIfAborted();
    if (attempt) await delay(attempt === 1 ? 1000 : 4000,undefined,{signal:stop});
    const timeout = AbortSignal.timeout(12000);
    let response: Response;
    try {
      response = await fetch(url,{
        redirect:"error",signal:AbortSignal.any([stop,timeout]),
        headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
      });
      if (response.ok) return permissions.parse(await response.json());
    } catch (error) {
      stop.throwIfAborted();
      if (!timeout.aborted && !(error instanceof TypeError)) throw error;
      if (attempt >= 2) throw new PermissionQueryError(timeout.aborted ? "请求超时" : "连接失败");
      continue;
    }
    await response.body?.cancel();
    const status = response.status;
    if (attempt >= 2 || (status < 500 && status !== 408 && status !== 429))
      throw new PermissionQueryError("HTTP "+status);
  }
}

/** 只携带固定分类或 HTTP 状态，便于定位权限服务故障，不记录请求地址和上游原文。 */
export class PermissionQueryError extends Error {}

/** 分页读取推理授权。默认空间只补入人工确认的确切型号，接口异常不能误作空清单。 */
export async function authorizedModels(workspace:string, key:string, stop:AbortSignal, defaults = ""):Promise<Set<string>> {
  if (!/^[a-z0-9][a-z0-9-]{2,61}[a-z0-9]$/.test(workspace)) throw new Error("业务空间 ID 无效");
  const allowed = new Set<string>();
  const confirmed = confirmedModels(workspace,defaults);
  const base = "https://" + workspace + ".cn-beijing.maas.aliyuncs.com/api/v1/models/permissions";
  for (let page=1; page<=20; page++) {
    const url = base+"?authorization_scope=AUTHORIZED&action=INFERENCE&page_size=200&page_no="+page;
    const {output} = await permissionPage(url,key,stop);
    for (const item of output.permissions) {
      // 只在授权清单缺项时采用已核实的配置，清单中明确拒绝的型号不补入。
      confirmed.delete(item.model);
      if (item.permissions.inference) allowed.add(item.model);
    }
    if (page*200 >= output.total) {
      for (const name of confirmed) allowed.add(name);
      return allowed;
    }
  }
  throw new Error("权限清单过长");
}

/** 本地能力与通用域名原有服务独立。分离讲话必须有受控音频临时存储。 */
export function cloudOptions(allowed:Set<string>, staging:boolean): Pick<StudioCapabilities,"cloudSpeech"|"generation"> {
  const generation:string[] = [];
  for (const [kind, model] of Object.entries(models)) {
    if (kind === "speech" || !allowed.has(model)) continue;
    if ((kind === "videoedit" || kind === "separation") && !staging) continue;
    generation.push(kind);
  }
  return {cloudSpeech:allowed.has(models.speech), generation};
}
