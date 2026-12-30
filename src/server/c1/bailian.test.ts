// @vitest-environment node
/** 内容工作台百炼权限回归。只模拟只读接口，不调用生成服务。 */
import { afterEach, expect, it, vi } from "vitest";
import { submissionDenial } from "../../../scripts/c1-worker/receipts.mts";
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

it("逐个核对六个北京型号，私有存储、转写和普通素材能力独立", async () => {
  const names = ["happyshrimp-2.0","qwen-audio-3.1-tts-next","qwen-image-3.5","fun-asr-flash-2026-06-15",
    "wan2.7-videoedit","qwen-audio-3.1-captioner"];
  const denied = {model:names[0],permissions:{inference:false}};
  const request = vi.fn().mockResolvedValueOnce(list()).mockResolvedValueOnce(Response.json({
    success:true,output:{total:1,permissions:[denied]},
  }));
  vi.stubGlobal("fetch",request);
  const config = "llm-example:"+names.join(",");
  const allowed = await authorizedModels("llm-example","test",signal,config);
  expect(cloudOptions(allowed,false)).toEqual({cloudSpeech:true,generation:["music","effect","rgba"]});
  expect(cloudOptions(allowed,true)).toEqual({cloudSpeech:true,generation:["music","effect","rgba","videoedit","separation"]});
  expect(cloudOptions(new Set(["fun-asr-flash","qwen-image","happyshrimp-1.0"]),true))
    .toEqual({cloudSpeech:false,generation:[]});
  const restricted = await authorizedModels("llm-example","test",signal,config);
  expect(cloudOptions(restricted,false)).toEqual({cloudSpeech:true,generation:["effect","rgba"]});
});

it("只对接单拒绝提示开通或授权问题，不泄漏原文，不误判下载失败", () => {
  const trace = {status:403,stage:"submit",code:"AccessDenied.Unpurchased",requestId:"private"};
  const model = "happyshrimp-2.0";
  const denial = submissionDenial(model,trace);
  expect(denial?.message).toContain("尚未");
  expect(denial?.message).not.toContain("private");
  expect(submissionDenial(model,{...trace,status:401,code:"InvalidApiKey"})?.message).toContain("密钥");
  for (const stage of ["download","query"]) expect(submissionDenial(model,{...trace,stage})).toBeUndefined();
  expect(submissionDenial(model,{...trace,status:500})).toBeUndefined();
});

it.each(["网络中断","服务暂不可用"])("权限刷新遇到%s时只重查同一页", async cause => {
  const request = vi.fn();
  if (cause === "网络中断") request.mockRejectedValueOnce(new TypeError("fetch failed"));
  else request.mockResolvedValueOnce(new Response("",{status:503}));
  request.mockResolvedValueOnce(list());
  vi.stubGlobal("fetch",request);
  expect(await authorizedModels("llm-example","test",signal,defaults)).toEqual(new Set(["happyshrimp-2.0"]));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][0]).toBe(request.mock.calls[0][0]);
});

it("停止工作进程时不继续刷新权限", async () => {
  const controller = new AbortController();
  const request = vi.fn(/** 收到临时限流后停止，不继续排队。 */ async () => {
    controller.abort();
    return new Response("",{status:429});
  });
  vi.stubGlobal("fetch",request);
  await expect(authorizedModels("llm-example","test",controller.signal,defaults)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});
