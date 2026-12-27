import { getA2Assets } from "@/config/a2-samples";
import type { C1Project, C1ProjectContext, C1ProjectIndex } from "@/domain/c1/projects";
import { A2Error } from "@/server/a2/http";
import { assetView, recordView, type AssetRow, type RecordRow } from "@/server/a2/library";
import { withGenerationLibrary } from "@/server/a2/generation-store";
import { currentA2Entry, historicalStoreCards, recordA2Entry } from "@/server/a2/entry-scope";
import { isShopAppOpen } from "@/domain/shops";
import { listOwnedShops, listPublicShops } from "@/server/shops/store";

type ProjectRow = RecordRow & { sourceJobId: string | null };

// 来源取自成功任务的真实归档关系。手工工程和从母版创建的副本没有来源任务。
const projectSelect = `SELECT r.*, CASE WHEN p.record IS NOT NULL THEN 'occ' END AS editor,
  (SELECT g.id FROM a2_generations g WHERE g.owner=r.owner AND g.card=r.card
    AND g.work=r.id AND g.status='succeeded' ORDER BY g.created DESC, g.id LIMIT 1) AS sourceJobId
  FROM records r LEFT JOIN occ_projects p ON p.record=r.id`;

function projectView(row: ProjectRow): C1Project {
  return { ...recordView(row), sourceJobId: row.sourceJobId };
}

export function listProjects(owner: string, cardId: string | null, merchantOwner?: string): C1ProjectIndex {
  const shops = merchantOwner === undefined ? listPublicShops("a2")
    : listOwnedShops(merchantOwner).filter(shop => isShopAppOpen(shop, "a2"));
  const cards = shops.flatMap(shop => shop.cards.map(point => ({
    cardId: point.cardId, name: shop.merchant.name + " · " + point.pointLabel,
  })));
  const entry = cardId !== null ? currentA2Entry(cardId) : null;
  // 顾客从独立主页进入时，新建工程使用本次已授权线上入口，不能回退实体卡。
  if (entry && !cards.some(card => card.cardId === entry.cardId)) {
    cards.push({ cardId: entry.cardId, name: entry.shop.merchant.name });
  }
  const enabled = new Set(entry ? historicalStoreCards(entry.shop.merchant.id)
    : shops.flatMap(shop => historicalStoreCards(shop.merchant.id)));
  return withGenerationLibrary(db => {
    const rows = db.prepare(projectSelect + " WHERE r.owner=? ORDER BY r.updated DESC, r.rowid DESC")
      .all(owner) as unknown as ProjectRow[];
    return { cards, projects: rows.filter(row => enabled.has(row.card)).map(projectView) };
  });
}

export function projectContext(owner: string, workId: string, cardId: string | null = null): C1ProjectContext {
  return withGenerationLibrary(db => {
    const row = db.prepare(projectSelect + " WHERE r.owner=? AND r.id=?").get(owner, workId) as unknown as ProjectRow | undefined;
    if (!row) throw new A2Error(404, "找不到这个剪辑工程。");
    const entry = recordA2Entry(row.card, cardId, "找不到这个剪辑工程。");
    const shop = entry.shop;
    const record = projectView(row);
    const personal = (db.prepare("SELECT * FROM assets WHERE owner=? ORDER BY rowid DESC").all(owner) as unknown as AssetRow[]).map(assetView);
    return {
      record, sourceJobId: record.sourceJobId, cardId: entry.cardId, merchantName: shop.merchant.name,
      assets: [...getA2Assets(shop.a2SamplePack), ...personal], privateIds: personal.map(asset => asset.id),
    };
  });
}
