/** 顾客根入口验收。用独立门店库测试发布、切换、停用和公开范围，不触发真实访问。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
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

it("没有开放门店只显示提示，草稿、停用和无主数据不参与单店判断",
  /** 页面在状态变化后重新判断，不为判断唯一门店而创建线上点位。 */
  (): void => {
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
    render(CustomerEntryPage());
    expect(screen.getByRole("heading")).toHaveTextContent("门店暂未开放");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.body).not.toHaveTextContent(/草稿门店|暂停门店|无主门店/);
    const only = publish("two", "营业门店");
    expect(CustomerEntryPage).toThrow("redirect /s/" + only.merchant.id);
    expect(withShopDb(
      /** 跳转前只读公开状态，避免签发新的线上点位。 */
      (db: DatabaseSync) => db.prepare("SELECT 1 FROM shop_storefront_entries").get(),
    )).toBeUndefined();
  },
);

it("多店可直接选择已发布门店，不显示点位或创建访问记录",
  /** 同名分店靠地址区分，尚未开通任何单项应用的门店也可进入主页。 */
  (): void => {
    const draft = publish("one", "青禾书店");
    const first = saveShop("one", draft.merchant.id, {
      ...draft, merchant: { ...draft.merchant, address: "青禾路 18 号" },
    });
    const second = publish("two", "青禾书店");
    const paused = publish("two", "暂停门店");
    saveShop("two", paused.merchant.id, { ...paused, status: "paused" });
    createShop("one", { name: "未公开门店", category: "other" });
    render(CustomerEntryPage());

    expect(screen.getByRole("heading")).toHaveTextContent("选择门店");
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(screen.getByRole("link", { name: /青禾书店\s*青禾路 18 号/ })).toHaveAttribute("href", "/s/" + first.merchant.id);
    expect(screen.getByRole("link", { name: "青禾书店" })).toHaveAttribute("href", "/s/" + second.merchant.id);
    expect(document.querySelector("form, input")).toBeNull();
    expect(document.body).not.toHaveTextContent(/暂停门店|未公开门店|点位码|扫码|NFC/);
    expect(document.body.innerHTML).not.toContain(first.cards[0].cardId);
    expect(document.body.innerHTML).not.toContain(second.cards[0].cardId);
    expect(withShopDb(
      /** 单纯列出门店不会给任一门店创建线上点位。 */
      (db: DatabaseSync) => db.prepare("SELECT 1 FROM shop_storefront_entries").get(),
    )).toBeUndefined();

    saveShop("two", second.merchant.id, { ...second, status: "paused" });
    expect(CustomerEntryPage).toThrow("redirect /s/" + first.merchant.id);
  },
);
