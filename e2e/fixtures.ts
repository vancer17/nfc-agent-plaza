/** 默认页面和 API 共用正式账号。手动新建的浏览器上下文保持游客身份。 */
import { randomUUID } from "node:crypto";
import { expect, test as base, type APIRequestContext } from "@playwright/test";

export { expect, type APIRequestContext, type Locator, type Page, type Request, type Route } from "@playwright/test";

type Merchant = {
  credentials: { username: string; password: string };
  state: Awaited<ReturnType<APIRequestContext["storageState"]>>;
};
type SignIn = (request: APIRequestContext) => Promise<void>;

export const test = base.extend<{ signIn: SignIn }, { merchant: Merchant }>({
  merchant: [async ({ playwright }, provide, worker) => {
    const external = process.env.PLAYWRIGHT_EXTERNAL_SERVER === "1" && process.env.PLAZA_E2E_GROUP !== "empty";
    const username = external ? process.env.PLAZA_E2E_USER : "e2e-" + randomUUID().slice(0, 12);
    const password = external ? process.env.PLAZA_E2E_PASSWORD : randomUUID();
    if (!username || !password) throw new Error("外部测试实例请指定 PLAZA_E2E_USER 和 PLAZA_E2E_PASSWORD，使用已创建的专用测试账号。");
    const credentials = { username, password };
    const api = await playwright.request.newContext({ baseURL: worker.project.use.baseURL });
    try {
      const response = external
        ? await api.post("/api/auth/login", { data: credentials })
        : await api.post("/api/auth/register", { data: { ...credentials, displayName: "测试门店" } });
      expect(response.status()).toBe(external ? 200 : 201);
      await provide({ credentials, state: await api.storageState() });
    } finally { await api.dispose(); }
  }, { scope: "worker" }],
  context: async ({ context, merchant }, provide) => {
    await context.addCookies(merchant.state.cookies);
    await provide(context);
  },
  request: async ({ playwright, baseURL, merchant }, provide) => {
    const api = await playwright.request.newContext({ baseURL, storageState: merchant.state });
    try { await provide(api); } finally { await api.dispose(); }
  },
  signIn: async ({ merchant }, provide) => {
    await provide(async api => {
      expect((await api.post("/api/auth/login", { data: merchant.credentials })).status()).toBe(200);
    });
  },
});
