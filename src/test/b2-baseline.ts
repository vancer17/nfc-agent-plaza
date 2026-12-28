/**
 * B2 评测环境。每个用例独占临时门店库、正式登录会话和模型连接。
 * 仅测试入口可选择真实供应商，合成账号与样本不会写入工作台数据库。
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { z } from "zod";
import { register } from "@/server/auth/accounts";
import { resolveMerchantContext, SESSION_COOKIE } from "@/server/merchant-context";
import { createShop, saveShop } from "@/server/shops/store";
import type { ShopConfig } from "@/domain/shops";
import { startB2Provider } from "../../e2e/b2-provider.mjs";
import { reviewReady } from "../../test/fixtures/review";

/** 合成账号的实际门店归属和当前设备的会话头。 */
export interface B2Merchant {
  owner: string;
  cookie: string;
}

/** 注册新账号并通过真实会话反查归属，兼容首个账号的既有门店范围。 */
export async function registerB2Merchant(username: string): Promise<B2Merchant> {
  const headers = new Headers({ host: "localhost", "x-plaza-local-peer": "1" });
  const session = await register(headers, { username, password: randomUUID(), displayName: "合成评测商家" });
  const cookie = SESSION_COOKIE + "=" + session.token;
  return { cookie, owner: resolveMerchantContext(new Headers({ cookie })).owner };
}

/** 每条独立样本建一间已开放到店评价的门店，避免历史样例相互污染。 */
export function openB2Shop(owner: string, name = "青禾小馆"): ShopConfig {
  const shop = createShop(owner, { name, category: "restaurant" });
  return saveShop(owner, shop.merchant.id, reviewReady({ ...shop, status: "active", enabledApps: ["a1"] }));
}

/** 构造同源的商家 JSON 请求，交由正式路由完成身份及参数验证。 */
export function b2Post(cookie: string, path: string, body: unknown): Request {
  return new Request("http://localhost/api/b2/" + path, {
    method: "POST", headers: { origin: "http://localhost", cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 仅显式选中真实评测时读取专用连接，禁止沿用工作台共享密钥或 A1 地址。 */
function checkLiveTarget(): void {
  const url = z.url().safeParse(process.env.B2_LLM_BASE_URL);
  const target = url.success ? new URL(url.data) : null;
  if (target?.protocol !== "https:" || target.username || target.password || target.search || target.hash ||
      !process.env.B2_LLM_API_KEY?.trim() || !process.env.B2_LLM_MODEL?.trim()) {
    throw new Error("真实评测需要独立指定 B2 的 HTTPS 基址、密钥和模型。");
  }
}

/** 默认拉起独立回环替身。按测试生命周期关闭连接、撤销环境覆盖并移除临时数据库。 */
export async function setupB2Baseline(
  reply?: Parameters<typeof startB2Provider>[0] | "live",
): Promise<B2Merchant> {
  const directory = await mkdtemp(join(tmpdir(), "plaza-b2-"));
  onTestFinished(
    /** 清除本次测试写入的门店和会话，失败时同样执行。 */
    async (): Promise<void> => {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    },
  );
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
  vi.stubEnv("ALIBABA_API_KEY", undefined);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "b2-synthetic");
  vi.stubEnv("DEMO_CONTENT_OWNER", "b2-synthetic");
  if (reply === "live") {
    checkLiveTarget();
  } else {
    const { provider, baseUrl } = await startB2Provider(reply);
    onTestFinished(
      /** 等待该用例的回环服务关闭，不复用其他测试的连接。 */
      async (): Promise<void> => { await provider[Symbol.asyncDispose](); },
    );
    vi.stubEnv("B2_LLM_BASE_URL", baseUrl);
    vi.stubEnv("B2_LLM_MODEL", "test-b2");
    vi.stubEnv("B2_LLM_API_KEY", "fixture");
    vi.stubEnv("B2_LLM_TIMEOUT_MS", undefined);
    vi.stubEnv("B2_LLM_MAX_STEPS", undefined);
  }
  return registerB2Merchant("b2-owner");
}
