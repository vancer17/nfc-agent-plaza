// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createShop } from "@/server/shops/store";
import { groupBinding, prepareGroupHost, prepareHostShop, shopBinding, shopDatasourceId } from "./host-datasource";
import { groupScopeKey, ownerGroupKey } from "./group-snapshot";

let dir:string, file:string, socket:string, shop:ReturnType<typeof createShop>, server:Server|undefined;

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),"b1-"));
  file=join(dir,"analysis.sqlite");
  socket=join(dir,"sync.sock");
  vi.stubEnv("SHOP_DATA_DIR",dir);
  vi.stubEnv("B1_HOST_BINDINGS",undefined);
  shop=createShop("owner",{name:"经营分析",category:"restaurant"});
  vi.stubEnv("B1_HOST_SHOP_ID",shop.merchant.id);
  vi.stubEnv("B1_HOST_DATA_FILE",file);
  vi.stubEnv("B1_HOST_DATASOURCE_ID","local-catalog");
  vi.stubEnv("B1_HOST_SNAPSHOT_SOCKET",socket);
});
afterEach(async()=>{
  if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
  server=undefined;
  vi.unstubAllEnvs();
  rmSync(dir,{recursive:true,force:true});
});

async function listen(reply:string) {
  const received:Buffer[]=[];
  server=createServer({allowHalfOpen:true},client=>{
    client.on("data",data=>received.push(data));
    client.on("end",()=>client.end(reply));
  });
  await new Promise<void>((resolve,reject)=>server!.once("error",reject).listen(socket,resolve));
  return received;
}

it.skipIf(process.platform==="win32")("仅发送本店专用快照，接收端确认提交后才使用该数据源",async()=>{
  const received=await listen("OK\n");
  await expect(prepareHostShop(shop)).resolves.toBe("local-catalog");
  const bytes=Buffer.concat(received),separator=bytes.indexOf(10);
  const snapshot=readFileSync(file);
  expect(JSON.parse(bytes.subarray(0,separator).toString())).toEqual({
    shopId:shop.merchant.id,datasourceId:"local-catalog",bytes:snapshot.length,
  });
  expect(bytes.subarray(separator+1).equals(snapshot)).toBe(true);
  expect(snapshot.readUInt32BE(68)).toBe(0x42315348);
});

it.skipIf(process.platform==="win32")("快照未获确认时停止本轮分析，不能复用过期数据",async()=>{
  await listen("NO\n");
  await expect(prepareHostShop(shop)).rejects.toMatchObject({status:503});
});

it("绑定不同门店时拒绝同步，未配置套接字时仍能使用本机专用库",async()=>{
  const other=createShop("owner",{name:"其他店",category:"restaurant"});
  await expect(prepareHostShop(other)).rejects.toMatchObject({status:503});
  vi.stubEnv("B1_HOST_SNAPSHOT_SOCKET",undefined);
  await expect(prepareHostShop(shop)).resolves.toBe("local-catalog");
});

it.skipIf(process.platform==="win32")("多店单独绑定，跨店同步仅发送范围标识及专用库，原有单店配置继续生效", async () => {
  const other = createShop("owner", {name:"第二家",category:"restaurant"});
  const ids = [shop.merchant.id, other.merchant.id];
  const scopeKey = groupScopeKey("owner", ids);
  const extra = {datasourceId:"extra", dataFile:join(dir, "extra.sqlite")};
  const group = {datasourceId:"combined", dataFile:join(dir, "combined.sqlite"), socket};
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({shops:{[ids[1]]:extra}, groups:{[scopeKey]:group}}));
  expect(shopDatasourceId(ids[0])).toEqual("local-catalog");
  expect(shopBinding(ids[1])).toEqual(extra);
  expect(groupBinding(scopeKey)).toEqual(group);
  expect(groupBinding(ids[1])).toBeUndefined();
  expect(shopBinding(scopeKey)).toBeUndefined();
  await expect(prepareHostShop(other)).resolves.toBe("extra");
  await expect(prepareGroupHost(ids, "wrong")).rejects.toMatchObject({status:503});
  await expect(prepareGroupHost(ids, scopeKey, AbortSignal.abort())).rejects.toThrow();
  const received = await listen("OK\n");
  await expect(prepareGroupHost(ids, scopeKey)).resolves.toBe("combined");
  const bytes = Buffer.concat(received), separator = bytes.indexOf(10);
  const snapshot = readFileSync(group.dataFile);
  expect(JSON.parse(bytes.subarray(0, separator).toString())).toEqual({
    scopeKey, datasourceId:"combined", bytes:snapshot.length,
  });
  expect(bytes.subarray(separator+1).equals(snapshot)).toBe(true);
  expect(snapshot.readUInt32BE(68)).toBe(0x42314752);
});

it("错误配置、跨范围共用文件或数据源均不能触发上传", async () => {
  for (const entry of [
    {datasourceId:"other",dataFile:file},
    {datasourceId:"local-catalog",dataFile:join(dir,"other.sqlite")},
    {datasourceId:"other",dataFile:"relative.sqlite"},
    {datasourceId:"other",dataFile:join(dir,"other.sqlite"),socket:"socket"},
  ]) {
    vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({groups:{all:entry}}));
    expect(groupBinding("all")).toBeUndefined();
    await expect(prepareGroupHost(["one"], "all")).rejects.toMatchObject({status:503});
  }
  vi.stubEnv("B1_HOST_BINDINGS","{");
  expect(groupBinding("all")).toBeUndefined();
  expect(shopDatasourceId(shop.merchant.id)).toBe("local-catalog");
});

it.skipIf(process.platform==="win32")("经营者绑定通过独立绑定键同步，过期会话无法覆盖新范围", async () => {
  const first = [shop.merchant.id];
  const bindingKey = ownerGroupKey("owner");
  const group = {datasourceId:"dynamic", dataFile:join(dir, "owner.sqlite"), socket};
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({groups:{[bindingKey]:group}}));
  const original = groupScopeKey("owner", first);
  const ids = [...first, createShop("owner", {name:"新门店", category:"restaurant"}).merchant.id];
  await expect(prepareGroupHost(first, original, undefined, bindingKey)).rejects.toThrow("已变更");
  await expect(prepareGroupHost(ids, original, undefined, bindingKey)).rejects.toThrow("不匹配");
  const received = await listen("OK\n");
  await expect(prepareGroupHost(ids, groupScopeKey("owner", ids), undefined, bindingKey)).resolves.toBe("dynamic");
  const bytes = Buffer.concat(received);
  expect(JSON.parse(bytes.subarray(0,bytes.indexOf(10)).toString())).toMatchObject({
    scopeKey:bindingKey,datasourceId:"dynamic",
  });
});
