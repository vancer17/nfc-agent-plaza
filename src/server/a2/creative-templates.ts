/** 按匿名创作会话及门店保存创作设置；导入旧浏览器母版时不覆盖已保存内容。 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { A2_FILMING_STYLES, type CreativeTemplate } from "@/domain/a2/creative-templates";
import { isShopAppOpen } from "@/domain/shops";
import { getShop } from "@/server/shops/store";
import { A2Error } from "./http";
import { transaction, withLibrary } from "./library";

const templateSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(50),
  style: z.enum(A2_FILMING_STYLES),
  brief: z.string().max(750),
  shopName: z.boolean(),
}).strict();
const changeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), template: templateSchema }).strict(),
  z.object({ action: z.literal("import"), templates: z.array(templateSchema).max(40) }).strict(),
  z.object({ action: z.literal("delete"), id: z.string().min(1).max(100) }).strict(),
]);

/** 门店只提供当前公开的创作服务，关闭应用后不再接受新设置。 */
function checkShop(shopId: string): void {
  const shop = shopId.length <= 100 ? getShop(shopId) : null;
  if (!shop || !isShopAppOpen(shop, "a2")) throw new A2Error(404, "本店暂未开放碰卡出片。");
}

function withTemplates<T>(run: (db: DatabaseSync) => T): T {
  return withLibrary(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS a2_creative_templates (
      owner TEXT NOT NULL, shop TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
      updated TEXT NOT NULL, PRIMARY KEY(owner,shop,id)
    );`);
    return run(db);
  });
}

function list(db: DatabaseSync, owner: string, shopId: string): CreativeTemplate[] {
  return db.prepare("SELECT payload FROM a2_creative_templates WHERE owner=? AND shop=? ORDER BY updated DESC,id")
    .all(owner, shopId).map(row => templateSchema.parse(JSON.parse(String(row.payload))));
}

/** 读取本次会话在指定门店的创作设置，不因门店相同而合并其他会话。 */
export function listCreativeTemplates(owner: string, shopId: string): CreativeTemplate[] {
  checkShop(shopId);
  return withTemplates(db => list(db, owner, shopId));
}

/** 单条保存及删除互不覆盖；旧数据导入以原 ID 幂等执行。 */
export function changeCreativeTemplates(owner: string, shopId: string, raw: unknown): CreativeTemplate[] {
  checkShop(shopId);
  const parsed = changeSchema.safeParse(raw);
  if (!parsed.success) throw new A2Error(422, "请检查母版名称、拍摄想法及创作风格。");
  const action = parsed.data;
  return withTemplates(db => transaction(db, () => {
    if (action.action === "delete") {
      db.prepare("DELETE FROM a2_creative_templates WHERE owner=? AND shop=? AND id=?").run(owner, shopId, action.id);
    } else {
      const templates = action.action === "save" ? [action.template] : action.templates;
      const existing = new Set(list(db, owner, shopId).map(template => template.id));
      const nextIds = new Set([...existing, ...templates.map(template => template.id)]);
      if (nextIds.size > 40) throw new A2Error(422, "本次会话最多保存 40 份创作母版，请先移除不再使用的母版。");
      const insert = db.prepare(`INSERT INTO a2_creative_templates(owner,shop,id,payload,updated) VALUES(?,?,?,?,?)
        ON CONFLICT(owner,shop,id) ${action.action === "import" ? "DO NOTHING" : "DO UPDATE SET payload=excluded.payload,updated=excluded.updated"}`);
      for (const template of templates) insert.run(owner, shopId, template.id, JSON.stringify(template), new Date().toISOString());
    }
    return list(db, owner, shopId);
  }));
}
