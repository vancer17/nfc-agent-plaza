/** 百炼北京业务空间。仅在工作进程读授权清单，不传送经营或媒体数据，不写入任何云端配置。 */
import { z } from "zod";
import type { StudioCapabilities } from "../../src/domain/c1/studio.ts";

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
  if (selected.length > 6 || selected.some(/** 禁止通配符与非型号参数。 */ name => !/^[a-z0-9.-]{1,64}$/.test(name)))
    return new Set();
  return new Set(selected);
}

/** 分页读取推理授权。默认空间只补入人工确认的确切型号，接口异常不能误作空清单。 */
export async function authorizedModels(workspace:string, key:string, stop:AbortSignal, defaults = ""):Promise<Set<string>> {
  if (!/^[a-z0-9][a-z0-9-]{2,61}[a-z0-9]$/.test(workspace)) throw new Error("业务空间 ID 无效");
  const allowed = new Set<string>();
  const base = "https://" + workspace + ".cn-beijing.maas.aliyuncs.com/api/v1/models/permissions";
  for (let page=1; page<=20; page++) {
    const response = await fetch(base+"?authorization_scope=AUTHORIZED&action=INFERENCE&page_size=200&page_no="+page,{
      redirect:"error",signal:AbortSignal.any([stop,AbortSignal.timeout(40000)]),
      headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
    });
    if (!response.ok) throw new Error("百炼权限查询失败");
    const {output} = permissions.parse(await response.json());
    for (const item of output.permissions) if (item.permissions.inference) allowed.add(item.model);
    if (page*200 >= output.total) {
      for (const name of confirmedModels(workspace,defaults)) allowed.add(name);
      return allowed;
    }
  }
  throw new Error("权限清单过长");
}

/** 本地能力与通用域名原有服务独立。分离讲话必须有受控音频临时存储。 */
export function cloudOptions(allowed:Set<string>, staging:boolean): Pick<StudioCapabilities,"cloudSpeech"|"generation"> {
  const generation:string[] = [];
  if (allowed.has("happyshrimp-2.0")) generation.push("music");
  if (allowed.has("qwen-audio-3.1-tts-next")) generation.push("effect");
  if (allowed.has("qwen-image-3.5")) generation.push("rgba");
  if (staging && allowed.has("wan2.7-videoedit")) generation.push("videoedit");
  if (staging && allowed.has("qwen-audio-3.1-captioner")) generation.push("separation");
  return {cloudSpeech:allowed.has("fun-asr-flash-2026-06-15"), generation};
}
