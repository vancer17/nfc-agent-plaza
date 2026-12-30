// @vitest-environment node
/**
 * B2 资料读取的 SQLite 集成检查。通过真实门店和手动请求取得查询权限，
 * 验证查询时的历史快照与提交时仍须有效的公开配置，不调用模型。
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it, vi } from "vitest";
import { b2CanBatch, type B2StoreField, type B2Task } from "@/domain/b2/schema";
import type { ShopConfig } from "@/domain/shops";
import { saveShop, withShopDb } from "@/server/shops/store";
import { openB2Shop } from "@/test/b2-baseline";
import { createTask, visit } from "@/test/b2-evaluation-cases";
import { B2_FEEDBACK_EXCERPT, B2_FEEDBACK_WINDOW, B2_STORE_ITEM_LIMIT } from "./context";
import { b2DeliverySchema } from "./delivery";
import { beginB2Run, finishB2Run, getB2GenerationContext, getB2Task, patchB2Task, reviewB2Tasks } from "./repository";

const owner = "materials-owner";
const delivery = b2DeliverySchema.parse({ needsHuman: false, draft: "谢谢您分享这次的感受。" });

beforeEach(/** 每例独占门店库，不读取部署配置。 */ (): (() => void) => {
  const directory = mkdtempSync(join(tmpdir(), "b2-materials-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
  return /** 结束时释放本例的数据和环境覆盖。 */ (): void => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  };
});

/** 真实店内反馈经本轮商家输入取得查询权限，返回同一运行的任务及读写凭证。 */
function start(shop: ShopConfig): { task: B2Task; context: ReturnType<typeof getB2GenerationContext> } {
  const current = createTask(owner, shop, "今天出餐怎么样？", 4);
  const task = beginB2Run(owner, current.id, {
    action: "revise", revision: current.revision, message: "最近还有其他人提到过出餐吗？帮我回一下。",
  });
  return { task, context: getB2GenerationContext(owner, task) };
}

it("排除本条、异店、平台和缺评分的记录，按原反馈计数，新增反馈不撤销上次查询",
  /** 实际写入两条同文反馈，多词重复命中同一条时仍只算一次。 */
  (): void => {
    const shop = openB2Shop(owner);
    visit(openB2Shop(owner, "分店"), "分店的出餐速度。", 4);
    createTask(owner, shop, "平台的出餐评价。", 4, "meituan");
    const legacy = visit(shop, "缺失评分的出餐评价。", 4);
    withShopDb(/** 将一条旧记录还原为没有评分的快照。 */ (db: DatabaseSync): void => {
      db.prepare("UPDATE store_feedback SET payload=json_remove(payload,'$.score') WHERE visit=?").run(legacy);
    });
    const { task, context } = start(shop);
    const find = context.findRelatedFeedback;
    if (!find) throw new Error("未取得店内反馈查询权限");
    expect(find({ terms: ["出餐"], limit: 5 })).toEqual({ scanned: 0, matched: 0, returned: 0, hasMore: false, excerpts: [] });

    const negative = "这回出餐不慢。", delayed = "催了两次，等了四十分钟才上菜。";
    visit(shop, negative, 4);
    visit(shop, delayed, 4);
    visit(shop, delayed, 4);
    expect(find({ terms: ["出餐慢", "%"], limit: 5 })).toEqual({ scanned: 3, matched: 0, returned: 0, hasMore: false, excerpts: [] });
    expect(find({ terms: ["出餐"], limit: 1 })).toEqual({
      scanned: 3, matched: 1, returned: 1, hasMore: false, excerpts: [{ text: negative, truncated: false }],
    });
    const snapshot = find({ terms: ["上菜", "催了", "催了", "出餐"], limit: 2 });
    visit(shop, "第三条催了两次。", 4);
    expect(snapshot).toEqual({
      scanned: 3, matched: 3, returned: 2, hasMore: true,
      excerpts: [{ text: delayed, truncated: false }, { text: delayed, truncated: false }],
    });
    expect(finishB2Run(owner, task.id, context.runId, delivery, context.verifyStore).draft).toBe(delivery.draft);
  },
);

it("检索窗口在短词匹配前确定，结果上限只限制返回片段",
  /** 旧反馈即使精确命中也不扩大近期范围。最新原评须在限定窗口前排除。 */
  (): void => {
    const shop = openB2Shop(owner);
    visit(shop, "旧记录的出餐情况。", 4);
    for (let index = 1; index <= B2_FEEDBACK_WINDOW; index++) visit(shop, "出餐记录 " + index, 4);
    const find = start(shop).context.findRelatedFeedback;
    if (!find) throw new Error("未取得店内反馈查询权限");
    expect(find({ terms: ["旧记录"], limit: 5 })).toEqual({
      scanned: B2_FEEDBACK_WINDOW, matched: 0, returned: 0, hasMore: false, excerpts: [],
    });
    expect(find({ terms: ["出餐"], limit: 1 })).toEqual({
      scanned: B2_FEEDBACK_WINDOW, matched: B2_FEEDBACK_WINDOW, returned: 1, hasMore: true,
      excerpts: [{ text: "出餐记录 " + B2_FEEDBACK_WINDOW, truncated: false }],
    });
  },
);

it("片段即使仅省略开头也标记截断，完整短文与恰好到上限的文本保持原样",
  /** 按 SQLite 字符位置检查两端省略和补充平面字符，不按 UTF-16 长度推断截断。 */
  (): void => {
    const shop = openB2Shop(owner);
    const exact = "茶" + "🍵".repeat(B2_FEEDBACK_EXCERPT - 1);
    const left = "前".repeat(B2_FEEDBACK_EXCERPT), right = "后".repeat(B2_FEEDBACK_EXCERPT);
    visit(shop, exact, 4);
    visit(shop, "茶" + right, 4);
    visit(shop, left + "茶", 4);
    visit(shop, left + "茶" + right, 4);
    const find = start(shop).context.findRelatedFeedback;
    if (!find) throw new Error("未取得店内反馈查询权限");
    const result = find({ terms: ["茶"], limit: 4 });
    expect(result).toMatchObject({ scanned: 4, matched: 4, returned: 4, hasMore: false });
    const [both, prefix, suffix, full] = result.excerpts;
    expect(both.truncated).toBe(true);
    expect(both.text).toContain("前茶后");
    expect(both.text).toHaveLength(B2_FEEDBACK_EXCERPT);
    expect(prefix.truncated).toBe(true);
    expect(prefix.text.endsWith("茶")).toBe(true);
    expect(prefix.text.length).toBeLessThan(B2_FEEDBACK_EXCERPT);
    expect(suffix).toEqual({ text: "茶" + right.slice(1), truncated: true });
    expect(full).toEqual({ text: exact, truncated: false });
  },
);

it("项目余量按筛选条件计算，首次出现额外命中即使前页未变也阻止过期写回",
  /** 两次读取看到相同的项目列表。修改未显示项目后仅筛选结果的完整性发生变化。 */
  (): void => {
    const shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    const items = Array.from({ length: B2_STORE_ITEM_LIMIT },
      /** 恰好一页的项目都符合描述筛选。 */
      (_entry: unknown, index: number): ShopConfig["items"][number] => ({
        id: randomUUID(), merchantId: shopId, name: "茶饮" + index, description: "无糖", type: "custom",
      }),
    );
    const extra = { ...items[0], id: randomUUID(), name: "冷饮", description: "低糖" };
    const saved = saveShop(owner, shopId, { ...shop, items: [...items, extra] });
    const all = start(saved), filtered = start(saved);
    const visible = items.map(/** 工具不披露内部编号。 */ ({ name, description }: ShopConfig["items"][number]): {
      name: string; description: string;
    } => ({ name, description }));
    expect(all.context.readStore({ fields: ["items"] })).toEqual({ items: visible, hasMoreItems: true });
    expect(filtered.context.readStore({ fields: ["items"], terms: ["无糖"] })).toEqual({ items: visible, hasMoreItems: false });
    expect(filtered.context.readStore({ fields: ["items"], terms: ["未配置"] })).toEqual({ items: [], hasMoreItems: false });
    expect(filtered.context.readStore({ fields: ["hours"] })).toEqual({ hours: "" });

    saveShop(owner, shopId, { ...saved, items: [...items, { ...extra, description: "无糖" }] });
    expect(/** 写事务复核已用资料，调用方即使没有再次轮询也不能写入。 */ (): B2Task =>
      finishB2Run(owner, filtered.task.id, filtered.context.runId, delivery, filtered.context.verifyStore),
    ).toThrow(/资料已有更新/);
    expect(getB2Task(owner, filtered.task.id)).toEqual(filtered.task);
    expect(filtered.context.isActive()).toBe(false);
    expect(finishB2Run(owner, all.task.id, all.context.runId, delivery, all.context.verifyStore).draft).toBe(delivery.draft);
  },
);

it("交付后只撤销使用过已变更配置组的本店生成依据，旧勾选不能提交",
  /** 在真实门店保存事务里分别改变门店介绍、营业时间和项目，检查决定、正文和核实要求。 */
  (): void => {
    let shop = openB2Shop(owner);
    const shopId = shop.merchant.id;
    /** 通过受控工具交付，保存使用的配置组，不落库模型检索词。 */
    function deliver(store: ShopConfig, fields: B2StoreField[], needsHuman: boolean = false): B2Task {
      const { task, context } = start(store);
      for (const field of fields) context.readStore({ fields: [field] });
      return finishB2Run(owner, task.id, context.runId, b2DeliverySchema.parse({ ...delivery, needsHuman }), context.verifyStore);
    }
    const hours = deliver(shop, ["hours", "hours"]);
    const multi = deliver(shop, ["hours", "items"], true);
    const profile = deliver(shop, ["profile"]);
    const items = deliver(shop, ["items"]);
    const direct = deliver(shop, []);
    const other = deliver(openB2Shop(owner, "分店"), ["profile", "hours", "items"]);
    const legacy = deliver(shop, ["hours"]);
    withShopDb(/** 将仍未写回的新任务还原为仅有旧审校字段的存量行。 */ (db: DatabaseSync): void => {
      db.prepare(`UPDATE b2_reply_tasks SET payload=json_remove(
        json_set(payload,'$.reviewedDraft',json_extract(payload,'$.generatedDraft')),'$.generatedDraft') WHERE id=?`).run(legacy.id);
    });
    expect(hours.generatedDraft?.fields).toEqual(["hours"]);
    const copied = patchB2Task(owner, hours.id, { action: "copied", draftVersion: hours.draftVersion, revision: hours.revision });
    const selection = { shopId, scope: "batch", action: "adopt", items: [
      { id: copied.id, draftVersion: copied.draftVersion, revision: copied.revision },
    ] };
    const [adopted] = reviewB2Tasks(owner, { ...selection, items: [
      { id: profile.id, draftVersion: profile.draftVersion, revision: profile.revision },
    ] });
    shop = saveShop(owner, shopId, { ...shop, merchant: { ...shop.merchant, description: "新介绍" } });
    expect(getB2Task(owner, profile.id)).toMatchObject({ decision: adopted.decision, generatedDraft: null });
    expect(getB2Task(owner, hours.id)).toEqual(copied);
    expect(getB2Task(owner, legacy.id)).toEqual(legacy);
    expect(getB2Task(owner, multi.id)).toEqual(multi);
    shop = saveShop(owner, shopId, { ...shop, merchant: { ...shop.merchant, businessHours: "每天 8 点至 15 点" } });
    expect(getB2Task(owner, legacy.id)).toMatchObject({ draft: legacy.draft, generatedDraft: null, revision: legacy.revision + 1 });
    const changed = getB2Task(owner, hours.id);
    expect(changed).toMatchObject({ generatedDraft: null, draft: hours.draft, draftVersion: hours.draftVersion, copiedAt: copied.copiedAt });
    expect(changed.revision).toBe(copied.revision + 1);
    expect(b2CanBatch(changed)).toBe(false);
    expect(/** 旧页面持有的版本已失效。 */ (): B2Task[] => reviewB2Tasks(owner, selection)).toThrow(/更新/);
    expect(getB2Task(owner, multi.id)).toMatchObject({ generatedDraft: null, analysis: { needsHuman: true } });
    expect(getB2Task(owner, items.id)).toEqual(items);
    saveShop(owner, shopId, { ...shop, items: [...shop.items, {
      id: randomUUID(), merchantId: shopId, name: "茶饮", description: "无糖", type: "custom",
    }] });
    expect(getB2Task(owner, items.id).generatedDraft).toBeNull();
    expect(getB2Task(owner, direct.id)).toEqual(direct);
    expect(getB2Task(owner, other.id)).toEqual(other);
  },
);

it("回退版本重新生成后修改地址，旧的地址查询不能撤销后来只查营业时间的稿件",
  /** 旧程序保留未知字段。模拟它完成新请求后两个版本的依据共存，验证配置更新不会误删说明。 */
  (): void => {
    const shop = openB2Shop(owner);
    const { task, context } = start(shop);
    context.readStore({ fields: ["profile"] });
    const first = finishB2Run(owner, task.id, context.runId, delivery, context.verifyStore);
    const revision = first.revision + 2;
    const note = "已按当前营业时间回复。";
    withShopDb(/** 同文重新生成时正文版本不变，旧程序只签发自己的记录。 */ (db: DatabaseSync): void => {
      db.prepare(`UPDATE b2_reply_tasks SET payload=json_set(payload,'$.replyNote',?,'$.revision',?,
        '$.reviewedDraft',json(?)) WHERE id=?`).run(note, revision, JSON.stringify({
        revision, draftVersion: first.draftVersion, fields: ["hours"],
      }), first.id);
    });
    saveShop(owner, shop.merchant.id, { ...shop, merchant: { ...shop.merchant, address: "新址十七号" } });
    const latest = getB2Task(owner, first.id);
    expect(latest).toMatchObject({ revision, replyNote: note, draft: first.draft, generatedDraft: null });
    expect(b2CanBatch(latest)).toBe(false);
  },
);

it.each([true, false])("升级与回退时旧触发器先安装为 %s，变更一次营业时间仅推进一次版本",
  /** 两个版本分别创建同名旧规则和候选新规则，模拟存量记录、新任务与回退后的混合记录。 */
  (legacyFirst: boolean): void => {
    let shop = openB2Shop(owner);
    /** 在有效运行中取营业时间，留下可验证的生成记录。 */
    function deliver(): B2Task {
      const { task, context } = start(shop);
      context.readStore({ fields: ["hours"] });
      return finishB2Run(owner, task.id, context.runId, delivery, context.verifyStore);
    }
    const legacy = deliver(), fresh = deliver(), both = deliver();
    withShopDb(/** 安装真实旧库中本测试涉及的营业时间分支与旧索引。 */ (db: DatabaseSync): void => {
      if (legacyFirst) db.exec("DROP TRIGGER b2_store_draft_change; DROP INDEX b2_store_drafts");
      db.exec(`CREATE INDEX b2_store_reviews ON b2_reply_tasks(owner,shop)
          WHERE json_array_length(payload,'$.reviewedDraft.fields')>0;
        CREATE TRIGGER b2_store_review_change AFTER UPDATE OF config ON shops BEGIN
          UPDATE b2_reply_tasks SET payload=json_set(payload,'$.reviewedDraft',NULL,'$.replyNote','',
              '$.revision',json_extract(payload,'$.revision')+1)
            WHERE owner=NEW.owner AND shop=NEW.id AND json_array_length(payload,'$.reviewedDraft.fields')>0
              AND EXISTS (SELECT 1 FROM json_each(payload,'$.reviewedDraft.fields') WHERE value='hours')
              AND json_extract(OLD.config,'$.merchant.businessHours') IS NOT json_extract(NEW.config,'$.merchant.businessHours');
        END;`);
      db.prepare(`UPDATE b2_reply_tasks SET payload=json_set(payload,'$.reviewedDraft',json_extract(payload,'$.generatedDraft'))
        WHERE id IN (?,?)`).run(legacy.id, both.id);
      db.prepare("UPDATE b2_reply_tasks SET payload=json_remove(payload,'$.generatedDraft') WHERE id=?").run(legacy.id);
    });
    // 升级会重新安装候选触发器；回退版本仅读取旧字段，不能批准新稿。
    for (const row of [legacy, fresh, both]) expect(b2CanBatch(getB2Task(owner, row.id))).toBe(true);
    withShopDb(/** 旧程序只能按旧字段判定资格。 */ (db: DatabaseSync): void => {
      expect(db.prepare("SELECT json_type(payload,'$.reviewedDraft') AS legacy FROM b2_reply_tasks WHERE id=?")
        .get(fresh.id)?.legacy).toBeNull();
    });
    for (const hours of ["每天 9 点至 18 点", "每天 8 点至 17 点"]) {
      shop = saveShop(owner, shop.merchant.id, { ...shop, merchant: { ...shop.merchant, businessHours: hours } });
      for (const row of [legacy, fresh, both]) {
        const saved = getB2Task(owner, row.id);
        expect(saved).toMatchObject({ revision: row.revision + 1, draft: row.draft, generatedDraft: null });
        expect(b2CanBatch(saved)).toBe(false);
      }
    }
  });
