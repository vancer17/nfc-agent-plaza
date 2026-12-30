/** 内容工作台的工程与来源查询。上层校验经营账号与当前点位，仓储再按内容归属过滤。 */
import { accessSync, constants, lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { getA2Assets } from "@/config/a2-samples";
import type { StudioSource } from "@/domain/c1/studio";
import type { C1Project, C1ProjectContext, C1ProjectIndex } from "@/domain/c1/projects";
import { A2Error } from "@/server/a2/http";
import { assetView, mediaPath, recordView, type AssetRow, type RecordRow } from "@/server/a2/library";
import { withGenerationLibrary } from "@/server/a2/generation-store";
import { currentA2Entry, historicalStoreCards, recordA2Entry } from "@/server/a2/entry-scope";
import { isShopAppOpen } from "@/domain/shops";
import { listOwnedShops, listPublicShops } from "@/server/shops/store";

type ProjectRow = RecordRow & { sourceJobId: string | null };

/** 只检查本地文件的元数据和读取权限，丢失或截断的原片不占据近期选片名额。 */
function readableFilm(row: AssetRow): boolean {
  const file = mediaPath(row.id, "video");
  try {
    const info = lstatSync(file);
    if (!info.isFile() || !info.size || info.size !== row.bytes) return false;
    accessSync(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** 直接按成功任务归档的素材读取原片，避免被任务页的最近 60 条限制、手动修改和衍生稿干扰。 */
export function listStudioSources(owner: string, cardId: string): StudioSource[] {
  const cards = historicalStoreCards(currentA2Entry(cardId).shop.merchant.id);
  // 以受配额限制的真实素材为准，已删除的项目不影响仍可播放的原片。
  const rows = withGenerationLibrary(/** 任务和素材都须归属于同一内容账号。 */ (db: DatabaseSync) =>
    db.prepare(`SELECT a.id, a.name, a.kind, a.frames, a.width, a.height, a.bytes,
      g.id AS jobId, g.work AS workId, g.created AS createdAt
      FROM a2_generations g JOIN assets a
        ON a.owner=g.owner AND a.id=CASE WHEN json_valid(g.asset) THEN json_extract(g.asset,'$.id') END
      WHERE g.owner=? AND g.card IN (${cards.map(/** 每个历史点位绑定一个参数。 */ (): string => "?").join(",")})
        AND g.status='succeeded' AND g.work IS NOT NULL AND a.kind='video' AND a.frames>0
      ORDER BY g.created DESC, g.id DESC`).all(owner, ...cards)
  ) as unknown as (AssetRow & Omit<StudioSource, "asset">)[];
  const videos = new Map<string, StudioSource>();
  for (const row of rows) {
    if (videos.has(row.id) || !readableFilm(row)) continue;
    videos.set(row.id, { asset: assetView(row), jobId: row.jobId, workId: row.workId, createdAt: row.createdAt });
  }
  return [...videos.values()];
}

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
