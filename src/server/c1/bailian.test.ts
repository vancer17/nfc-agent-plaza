/** 内容工作台百炼权限回归。只模拟只读接口，不调用生成服务。 */
import { afterEach, expect, it, vi } from "vitest";
import { authorizedModels, cloudOptions } from "../../../scripts/c1-worker/bailian.mts";

const signal = new AbortController().signal;
const defaults = "llm-example:happyshrimp-2.0";

/** 按百炼推理授权清单构造响应，保留显式无权限的条目。 */
function list(models: string[] = []): Response {
  return Response.json({success:true,output:{total:models.length,permissions:models.map(
    /** 默认不把可授权条目算成已授权。 */ model => ({model,permissions:{inference:model !== "disabled"}}))}});
}

afterEach(/** 避免权限模拟影响其他测试。 */ () => { vi.unstubAllGlobals(); });

it("默认空间只补入本空间核实过的确切型号，空清单本身不开放生成", async () => {
  const request = vi.fn(/** 每次调用返回独立响应。 */ async () => list());
  vi.stubGlobal("fetch",request);
  for (const config of ["","llm-other:happyshrimp-2.0","llm-example:*",defaults+":other"])
    expect(await authorizedModels("llm-example","test",signal,config)).toEqual(new Set());
  const models = await authorizedModels("llm-example","test",signal,defaults);
  expect(cloudOptions(models,false)).toEqual({cloudSpeech:false,generation:["music"]});
  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("https://llm-example.cn-beijing.maas.aliyuncs.com/api/v1/models/permissions?authorization_scope=AUTHORIZED"),
    expect.objectContaining({redirect:"error"}));
});

it("普通空间继续按推理授权筛选，异常不能触发默认空间补充", async () => {
  const request = vi.fn().mockResolvedValueOnce(list(["qwen-image-3.5","disabled"]))
    .mockResolvedValueOnce(new Response("",{status:403})).mockResolvedValueOnce(Response.json({success:false}));
  vi.stubGlobal("fetch",request);
  expect(await authorizedModels("llm-other","test",signal,defaults)).toEqual(new Set(["qwen-image-3.5"]));
  await expect(authorizedModels("llm-example","test",signal,defaults)).rejects.toThrow();
  await expect(authorizedModels("llm-example","test",signal,defaults)).rejects.toThrow();
  await expect(authorizedModels("evil.com","test",signal,defaults)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(3);
});
