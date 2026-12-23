/** 门店监控规则。按机位与视频源绑定隔离历史，发布与分析进程确认生效分别记录。 */
import "server-only";
import { z } from "zod";
import { monitorRuleSchema, type MonitorRule, type RuleSnapshot } from "@/domain/monitor-rules";
import { sameShopOrigin, ShopError, shopIdentity } from "@/server/shops/http";
import { requireMonitorAccess } from "./access";
import type { PrivateMonitorConfig } from "./config";
import { currentConfig, readMonitorConfig, withMonitorDb } from "./repository";

/** 商家侧标定与试算接口共用的路由参数。 */
export type RuleContext = { params: Promise<{ id: string; cameraId: string }> };

/** 机位换绑后重新标定，不沿用其他视频源的门线和区域。 */
interface Binding {
  owner: string;
  shopId: string;
  cameraId: string;
  sourceId: string;
}

/** 仅供服务端和分析进程连接源，禁止将私有地址写入规则或返回客户端。 */
interface RuleAccess extends Binding {
  source: PrivateMonitorConfig["sources"][number];
}

/** 核验来源、监控会话、门店归属、启用状态和私有源登记，拒绝客户端自行指定源。 */
export async function requireRuleAccess(request: Request, context: RuleContext): Promise<RuleAccess> {
  sameShopOrigin(request);
  const authorized = await requireMonitorAccess(request);
  const { owner } = shopIdentity(request);
  const { id: shopId, cameraId } = await context.params;
  const camera = readMonitorConfig(owner, shopId).cameras.find(item => item.id === cameraId && item.enabled);
  const source = authorized.sources.find(item => item.shopId === shopId && item.id === camera?.sourceId);
  if (!source) throw new ShopError(404, "当前机位不可用，请刷新后重试。");
  return { owner, shopId, cameraId, sourceId: source.id, source };
}

const historyLimit = 10;
const release = z.object({ version: z.number().int().positive(), rule: monitorRuleSchema });
const timestamp = z.number().int().nonnegative();
const storedRules = z.object({
  version: z.number().int().nonnegative(),
  draft: monitorRuleSchema.nullable(),
  history: z.array(release).max(historyLimit),
  active: release.extend({ at: timestamp }).nullable(),
  // 最后一次回滚的目标版本，仅用于区分相同版本上的重复提交和冲突。
  rollbackFrom: z.number().int().positive().nullable(),
});

/** 数据库只保存一份发布历史，读取时以首条派生最近发布的规则。 */
type StoredRules = z.infer<typeof storedRules>;

/** 在同一快照内复核机位绑定并读写规则。写事务期间不读取文件、不请求分析服务。 */
function withRules(binding: Binding, update?: (current: StoredRules) => StoredRules): RuleSnapshot {
  const { owner, shopId, cameraId, sourceId } = binding;
  return withMonitorDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS monitor_rules (
      shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, camera TEXT NOT NULL, source TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (shop, owner, camera, source)
    )`);
    db.exec(update ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const config = currentConfig(db, owner, shopId);
      if (!config.cameras.some(item => item.id === cameraId && item.enabled && item.sourceId === sourceId)) {
        throw new ShopError(404, "当前机位不可用，请刷新后重试。");
      }
      const row = db.prepare(`SELECT payload FROM monitor_rules
        WHERE shop = ? AND owner = ? AND camera = ? AND source = ?`).get(shopId, owner, cameraId, sourceId);
      const current: StoredRules = row ? storedRules.parse(JSON.parse(String(row.payload))) : {
        version: 0, draft: null, history: [], active: null, rollbackFrom: null,
      };
      const next = update ? update(current) : current;
      if (next !== current) {
        db.prepare(`INSERT INTO monitor_rules (shop, owner, camera, source, payload) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(shop, owner, camera, source) DO UPDATE SET payload = excluded.payload`)
          .run(shopId, owner, cameraId, sourceId, JSON.stringify(next));
      }
      db.exec("COMMIT");
      const { version, draft, active, history } = next;
      return { version, draft, active, history, published: history[0] ?? null };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** 为标定页和分析进程读取绑定机位的草稿、发布历史及最后确认的生效状态。 */
export function readRules(owner: string, shopId: string, cameraId: string, sourceId: string): RuleSnapshot {
  return withRules({ owner, shopId, cameraId, sourceId });
}

/** 防止多个标定页面互相覆盖，确认生效不会使编辑版本失效。 */
function requireVersion(current: StoredRules, version: number): void {
  if (version !== current.version) throw new ShopError(409, "标定规则已更新，请重新载入后再编辑。");
}

/** 只保存经过领域校验的草稿，不改变当前发布与已生效的规则。 */
export function saveRuleDraft(binding: Binding, version: number, rule: MonitorRule | null): RuleSnapshot {
  return withRules(binding, current => {
    requireVersion(current, version);
    return { ...current, version: version + 1, draft: rule, rollbackFrom: null };
  });
}

/** 发布已保存草稿，或将历史版本复制为新版本。网络重试不重复发布，旧确认仍独立保留。 */
export function publishRules(binding: Binding, version: number, rollbackVersion?: number): RuleSnapshot {
  return withRules(binding, current => {
    const published = current.history[0];
    const rollbackFrom = rollbackVersion ?? null;
    if (current.version === version + 1 && published?.version === current.version
      && current.rollbackFrom === rollbackFrom) return current;
    requireVersion(current, version);
    const rule = rollbackFrom === null ? current.draft : current.history.find(item => item.version === rollbackFrom)?.rule;
    if (rule === undefined) throw new ShopError(422, "找不到可回滚的历史版本。");
    if (!rule || (!rule.line && !rule.zones.length)) throw new ShopError(422, "请先绘制并保存门线或区域。");
    if (rollbackFrom === null && JSON.stringify(rule) === JSON.stringify(published?.rule)) return current;
    const next = { version: version + 1, rule };
    const history = [next, ...current.history].slice(0, historyLimit);
    return { ...current, version: next.version, draft: rule, history, rollbackFrom };
  });
}

/** 仅接受当前发布版本的确认，重复上报保留首次生效时间，不改变编辑版本。 */
export function acknowledgeRules(
  owner: string, shopId: string, cameraId: string, sourceId: string, version: number, at: number,
): void {
  withRules({ owner, shopId, cameraId, sourceId }, current => {
    const published = current.history[0];
    if (!published || published.version !== version) throw new ShopError(409, "规则发布版本已变更，请重新载入。");
    if (current.active?.version === version) return current;
    return { ...current, active: { ...published, at: timestamp.parse(at) } };
  });
}
