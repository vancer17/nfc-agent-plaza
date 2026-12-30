/** 导入失败保留旧浏览器母版，服务端确认全部记录后才移除旧值。 */
import { afterEach, expect, it, vi } from "vitest";
import { legacyCreativeTemplateKey, loadCreativeTemplates } from "./creative-templates-client";

const old = { id: "legacy-id", name: "旧母版", style: "生活随拍", brief: "窗边", shopName: true };
afterEach(() => vi.unstubAllGlobals());

it("经营创作不会自动导入或删除匿名设备上的旧母版", /** 同店同浏览器依然保留身份边界。 */ async (): Promise<void> => {
  const key = legacyCreativeTemplateKey("shop-scope");
  const raw = JSON.stringify([old]);
  localStorage.setItem(key, raw);
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ templates: [] }));
  vi.stubGlobal("fetch", fetcher);
  await expect(loadCreativeTemplates("shop-scope", undefined, "merchant")).resolves.toEqual([]);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/a2/creative-templates?shopId=shop-scope&contentScope=merchant", expect.any(Object));
  expect(localStorage.getItem(key)).toBe(raw);
  localStorage.removeItem(key);
});

it("服务端失败时原值完整保留，重试确认成功才移除旧值", async () => {
  const key = legacyCreativeTemplateKey("shop-one");
  const raw = JSON.stringify([old]);
  localStorage.setItem(key, raw);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ templates: [] }))
    .mockResolvedValueOnce(Response.json({ error: "暂不可用" }, { status: 503 }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(loadCreativeTemplates("shop-one")).rejects.toThrow("暂不可用");
  expect(localStorage.getItem(key)).toBe(raw);
  fetchMock.mockResolvedValueOnce(Response.json({ templates: [old] }))
    .mockResolvedValueOnce(Response.json({ templates: [old] }));
  expect(await loadCreativeTemplates("shop-one")).toEqual([old]);
  expect(localStorage.getItem(key)).toBeNull();
  expect(fetchMock).toHaveBeenLastCalledWith(expect.stringContaining("shopId=shop-one"),
    expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "import", templates: [old] }) }));
});

it("服务端未确认全部母版以及损坏的旧内容都不会被清空", async () => {
  const key = legacyCreativeTemplateKey("shop-two");
  localStorage.setItem(key, JSON.stringify([old]));
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ templates: [] })));
  await expect(loadCreativeTemplates("shop-two")).rejects.toThrow("部分旧母版");
  expect(localStorage.getItem(key)).not.toBeNull();
  localStorage.setItem(key, "{broken");
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ templates: [] })));
  await expect(loadCreativeTemplates("shop-two")).rejects.toThrow("格式不完整");
  expect(localStorage.getItem(key)).toBe("{broken");
});
