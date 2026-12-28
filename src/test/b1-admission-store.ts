/**
 * B1 接入验证所用的临时门店，限独立 Node 测试进程使用。
 * 真实 MCP 客户端在进程内调用经营工具路由，快照和租约只访问本次创建的 SQLite 库。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { POST } from "@/app/api/b1/store-tools/route";
import { merchantSupplement } from "@/server/b1/chat-supplement";
import { openMapAccess } from "@/server/b1/field-investigation";
import { createThread, releaseThread, type HostThread } from "@/server/b1/host-chat-store";
import { prepareHostShop } from "@/server/b1/host-datasource";
import { storeToolHeader, storeToolServer } from "@/server/b1/store-tools";
import { createShop } from "@/server/shops/store";

/** 提供已经连接的单店经营工具客户端和本轮资源的释放操作。 */
export interface AdmissionStore {
  client: Client;
  /** 撤销本轮授权，保留客户端以便验证后续调用被拒绝。 */
  revoke(): void;
  /** 关闭客户端，释放租约，恢复测试环境并删除本次创建的临时库。 */
  close(): Promise<void>;
}

/** 把 SDK 发出的请求交给经营工具的 POST 入口，直接返回路由响应，无需监听端口。 */
async function fetchTools(url: string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(url, init);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  return POST(request);
}

/** 根据样本问题在含异店干扰数据的临时库签发授权，返回本店本轮的 MCP 客户端。 */
export async function startAdmissionStore(question: string): Promise<AdmissionStore> {
  const client = new Client({ name: "b1-admission", version: "1" });
  const dir = await mkdtemp(join(tmpdir(), "b1-admission-"));
  const original = new Map<string, string | undefined>();
  for (const key of ["SHOP_DATA_DIR", "PLAZA_CONFIG_FILE", "B1_HOST_SHOP_ID", "B1_HOST_BINDINGS", "B1_HOST_SNAPSHOT_SOCKET"]) {
    original.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.SHOP_DATA_DIR = dir;
  let thread: HostThread | undefined;

  /** 释放夹具签发的会话租约，重复调用不会影响其他验证。 */
  function revoke(): void {
    if (thread) releaseThread(thread);
    thread = undefined;
  }

  /** 在正常退出和初始化失败时收回测试资源，只恢复夹具接管的环境变量。 */
  async function close(): Promise<void> {
    try {
      try { revoke(); }
      finally { await client.close(); }
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }

  try {
    const owner = "b1-admission";
    const asOf = "2026-12-08T03:04:00.000Z";
    const shop = createShop(owner, { name: "云杉茶馆", category: "restaurant" });
    const other = createShop("other-owner", { name: "白桦茶馆", category: "restaurant" });
    for (const [id, current] of [[shop.merchant.id, 1736], [other.merchant.id, 9876]] as const) {
      merchantSupplement(id, "week", asOf, {
        scope: "全店", estimated: false, saveToShop: true,
        metrics: [{ label: "营业额", unit: "元", current, previous: 1200 }],
      });
    }
    process.env.B1_HOST_BINDINGS = JSON.stringify({
      shops: { [shop.merchant.id]: { datasourceId: "admission", dataFile: join(dir, "snapshot.sqlite") } },
    });
    const datasource = await prepareHostShop(shop);
    thread = createThread({ owner, shop: shop.merchant.id, datasource, period: "week", asOf }, "");
    const raw = openMapAccess(thread, false, question)["X-QwenPaw-Data-Mcp-Headers"];
    const credentials = z.record(z.string(), z.record(z.string(), z.string())).parse(JSON.parse(raw));
    const token = new Headers(credentials[storeToolServer]).get(storeToolHeader);
    if (!token) throw new Error("未获得经营工具的本轮凭证");
    await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1/api/b1/store-tools"), {
      fetch: fetchTools,
      requestInit: { headers: { [storeToolHeader]: token } },
    }));
    return { client, revoke, close };
  } catch (error) {
    await close();
    throw error;
  }
}
