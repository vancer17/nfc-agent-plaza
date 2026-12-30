/** 顾客根入口验收。用独立门店库测试发布、切换、停用和点位归属，不触发真实访问。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShopConfig } from "@/domain/shops";
import { createShop, saveShop, withShopDb } from "@/server/shops/store";
import CustomerEntryPage from "./page";

vi.mock("next/navigation",
  /** 只替代 Next 的响应跳转，使测试能直接核对目的地址。 */
  () => ({
    /** 跳转后中止页面渲染，与服务端的立即跳转一致。 */
    redirect(path: string): never { throw new Error("redirect " + path); },
  }),
);

let directory: string;
beforeEach(
  /** 每例创建独立目录，使真实 SQLite 的发布状态互不影响。 */
  (): void => {
    directory = mkdtempSync(join(tmpdir(), "customer-landing-"));
    vi.stubEnv("SHOP_DATA_DIR", directory);
  },
);
afterEach(
  /** 还原配置并清理本例目录。 */
  (): void => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  },
);

/** 发布一间没有开通单项应用、但能访问主页的门店。 */
function publish(owner: string, name: string): ShopConfig {
  const draft = createShop(owner, { name, category: "other" });
  return saveShop(owner, draft.merchant.id, { ...draft, status: "active" });
}

/** 模拟直接访问或使用顾客表单提交点位码。 */
function entry(point?: string | string[]): Promise<ReactElement> {
  return CustomerEntryPage({ searchParams: Promise.resolve({ point }) });
}

it("没有开放门店只显示提示，草稿、停用和无主数据不参与单店判断",
  /** 页面在状态变化后重新判断，不为判断唯一门店而创建线上点位。 */
  async (): Promise<void> => {
    createShop("one", { name: "草稿门店", category: "other" });
    const paused = publish("one", "暂停门店");
    saveShop("one", paused.merchant.id, { ...paused, status: "paused" });
    const orphan = publish("legacy", "无主门店");
    withShopDb(
      /** 构造升级后仍未被账号认领的历史门店。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE shops SET owner=NULL WHERE id=?").run(orphan.merchant.id);
      },
    );
    render(await entry());
    expect(screen.getByRole("heading")).toHaveTextContent("门店暂未开放");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.body).not.toHaveTextContent(/草稿门店|暂停门店|无主门店/);
    const only = publish("two", "营业门店");
    await expect(entry()).rejects.toThrow("redirect /s/" + only.merchant.id);
    expect(withShopDb(
      /** 跳转前只读公开状态，避免签发新的线上点位。 */
      (db: DatabaseSync) => db.prepare("SELECT 1 FROM shop_storefront_entries").get(),
    )).toBeUndefined();
  },
);

it("多店时不展示目录，手动输入点位码保留实体点位归属",
  /** 客户端限制点位码格式，服务端还要确认门店仍在开放。 */
  async (): Promise<void> => {
    const first = publish("one", "第一家店");
    const second = publish("two", "第二家店");
    render(await entry());
    expect(document.body).not.toHaveTextContent(/第一家店|第二家店/);
    expect(document.querySelector("a")).toBeNull();
    const input = screen.getByRole("textbox", { name: "点位码" });
    expect(input).toBeInvalid();
    expect(input).toHaveAttribute("pattern", "[A-Za-z0-9]{6}");
    const code = second.cards[0].cardId;
    await expect(entry(code.toLowerCase())).rejects.toThrow("redirect /t/" + code);
    saveShop("two", second.merchant.id, { ...second, status: "paused" });
    await expect(entry()).rejects.toThrow("redirect /s/" + first.merchant.id);
    render(await entry(code));
    expect(screen.getByRole("alert")).toHaveTextContent("点位码无效或已停用");
  },
);

it("无效或重复的点位参数不会跳往任意地址或误入唯一门店",
  /** 省略点位才允许自动选店，不把外部输入作为跳转目标。 */
  async (): Promise<void> => {
    const shop = publish("one", "唯一门店");
    render(await entry("//example.test"));
    render(await entry([shop.cards[0].cardId, shop.cards[0].cardId]));
    expect(screen.getAllByRole("alert")).toHaveLength(2);
  },
);
