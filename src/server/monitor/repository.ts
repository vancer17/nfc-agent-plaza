/** 门店监控仓储。分屏和分析规则各自保存版本，机位来自本店边缘清单。 */
import "server-only";
import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { defaultLayout, monitorLayoutSchema, type MonitorConfig, type MonitorLayoutInput } from "@/domain/monitor";
import { analysisConfigSchema, type AnalysisConfig, type AnalysisRule } from "@/domain/monitor-analytics";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { cameraNames, displayRules, savedTree, saveZoneNames } from "./display";
import type { PrivateMonitorConfig } from "./config";

/** 本机解锁记录供多个工作进程共同核验，表内不保存 Cookie 签名或访问码。 */
function sessionDb<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(/** 只存临时编号与到期时间。 */ db => {
    db.exec("CREATE TABLE IF NOT EXISTS monitor_sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    return run(db);
  });
}

/** 解锁时生成独立会话记录，并清理已经自然到期的记录。 */
export function registerMonitorSession(id: string, expires: number): void {
  sessionDb(/** 两次登录不会共用一个撤销标记。 */ db => {
    db.prepare("DELETE FROM monitor_sessions WHERE expires <= ?").run(Date.now());
    db.prepare("INSERT INTO monitor_sessions(id,expires) VALUES (?,?)").run(id, expires);
  });
}

/** 显式锁定同时中断沿用旧 Cookie 的长连接，无需等待其自然过期。 */
export function revokeMonitorSession(id: string): void {
  sessionDb(/** 撤销操作幂等。 */ db => db.prepare("DELETE FROM monitor_sessions WHERE id=?").run(id));
}

/** 所有同源工作进程看到一致的撤销结果。 */
export function activeMonitorSession(id: string): boolean {
  return sessionDb(/** 只检查请求自身的随机编号。 */ db =>
    !!db.prepare("SELECT 1 FROM monitor_sessions WHERE id=? AND expires>?").get(id, Date.now()));
}

/** 仅从旧记录读取布局字段。清单提供机位身份，设备树提供显示名。 */
export function currentConfig(db: DatabaseSync, owner: string, shopId: string, auth: PrivateMonitorConfig): MonitorConfig {
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_configs (
    shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (shop, owner)
  )`);
  const row = db.prepare(`SELECT m.payload FROM shops s
    LEFT JOIN monitor_configs m ON m.shop = s.id AND m.owner = s.owner
    WHERE s.id = ? AND s.owner = ?`).get(shopId, owner);
  if (!row) throw new ShopError(404, "找不到可管理的门店。");
  const saved = row.payload === null ? null : monitorLayoutSchema.strip().parse(JSON.parse(String(row.payload)));
  const sources = auth.sources.filter(s => s.shopId === shopId);
  const names = cameraNames(db, owner, shopId, sources.map(s => s.cameraId), savedTree(db, owner, shopId), true);
  const cameras = sources.map(/** 只投影可公开的机位字段。 */ s => ({
      id: s.cameraId, sourceId: s.id, name: names.get(s.cameraId)!.name, group: "默认分组", enabled: s.enabled,
    }));
  // 保留存量机位顺序，撤下失效来源，新机位按边缘清单的顺序追加。
  const additions = new Set(cameras.map(/** 以统计使用的稳定编号对齐。 */ c => c.id));
  const known = saved?.order.filter(/** 匹配已有机位并从待追加集合移出。 */ id => additions.delete(id)) ?? [];
  let layout = saved?.layout;
  if (!layout || cameras.some(/** 有新画面需要展示。 */ c => c.enabled && additions.has(c.id))) {
    const automatic = defaultLayout(cameras.filter(/** 停用机位保留顺序，不占显示位置。 */ c => c.enabled).length);
    if (!layout || layout < automatic) layout = automatic;
  }
  return { version: saved?.version ?? 0, cameras, layout, order: [...known, ...additions] };
}

/** 合并当前门店的布局和已验证的视频源，首次打开无需在数据库创建机位。 */
export function readMonitorConfig(owner: string, shopId: string, auth: PrivateMonitorConfig): MonitorConfig {
  return withShopDb(/** 校验归属并读取布局。 */ db => currentConfig(db, owner, shopId, auth));
}

/** 在同一写事务中校验版本并保存，避免覆盖其他窗口刚提交的改动。 */
export function monitorWrite<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(/** 成功才提交全部变动。 */ db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const next = run(db);
      db.exec("COMMIT");
      return next;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** 摄像头地址指纹仅在边缘使用，不交付给浏览器。 */
interface StoredAnalysis {
  config: AnalysisConfig;
  bindings: ReadonlyMap<string, string>;
}

/** 分析读取独立核验门店归属，无需视频墙布局存在或可读。 */
function storedAnalysis(db: DatabaseSync, owner: string, shopId: string): StoredAnalysis {
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_analytics (
    shop TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    owner TEXT NOT NULL, payload TEXT NOT NULL, bindings TEXT NOT NULL,
    PRIMARY KEY (shop, owner)
  )`);
  const row = db.prepare(`SELECT a.payload, a.bindings FROM shops s
    LEFT JOIN monitor_analytics a ON a.shop = s.id AND a.owner = s.owner
    WHERE s.id = ? AND s.owner = ?`).get(shopId, owner);
  if (!row) throw new ShopError(404, "找不到可管理的门店。");
  if (row.payload === null) return { config: { version: 0, cameras: [] }, bindings: new Map() };
  const bindings = new Map<string, string>();
  for (const [id, hash] of Object.entries(JSON.parse(String(row.bindings)))) {
    if (typeof hash === "string") bindings.set(id, hash);
  }
  return { config: analysisConfigSchema.parse(JSON.parse(String(row.payload))), bindings };
}

/** 原子替换规则和来源凭据指纹；机位删除后不留下孤立的绑定。 */
function writeAnalysis(db: DatabaseSync, owner: string, shopId: string, { config, bindings }: StoredAnalysis): void {
  db.prepare(`INSERT INTO monitor_analytics (shop, owner, payload, bindings) VALUES (?, ?, ?, ?)
    ON CONFLICT(shop, owner) DO UPDATE SET payload=excluded.payload, bindings=excluded.bindings`)
    .run(shopId, owner, JSON.stringify(config), JSON.stringify(Object.fromEntries(bindings)));
}

/** 只存布局及版本。提交的顺序必须覆盖当前门店的完整清单。 */
export function saveMonitorLayout(
  owner: string, shopId: string, auth: PrivateMonitorConfig, input: MonitorLayoutInput,
): MonitorConfig {
  return monitorWrite(/** 复查版本和清单，避免其他标签页覆盖布局。 */ db => {
    const current = currentConfig(db, owner, shopId, auth);
    if (current.version !== input.version) throw new ShopError(409, "监控布局已更新，请重新载入后再保存。");
    const ids = new Set(input.order);
    if (ids.size !== input.order.length || current.order.length !== ids.size ||
        current.order.some(/** 禁止漏掉机位或借用其他门店的编号。 */ id => !ids.has(id))) {
      throw new ShopError(422, "画面顺序与当前视频源不匹配，请刷新后再保存。");
    }
    const next = { version: current.version + 1, layout: input.layout, order: input.order };
    db.prepare(`INSERT INTO monitor_configs (shop, owner, payload) VALUES (?, ?, ?)
      ON CONFLICT(shop, owner) DO UPDATE SET payload = excluded.payload`)
      .run(shopId, owner, JSON.stringify(next));
    return { ...next, cameras: current.cameras };
  });
}

/** 用同机私有源表核对门店、机位、来源及码流，并遮蔽可能包含凭据的原始地址。 */
function fingerprint(shopId: string, rule: AnalysisRule, auth: PrivateMonitorConfig): string | undefined {
  const source = auth.sources.find(/** 机位和来源须属于同一条清单记录。 */ s =>
    s.shopId === shopId && s.cameraId === rule.cameraId && s.id === rule.sourceId);
  const url = source?.enabled ? source[rule.quality] : undefined;
  return url ? createHmac("sha256", auth.accessKey).update(url).digest("hex") : undefined;
}

/** 仅返回与当前清单及码流地址同时匹配的规则，旧地址标定需要重新确认。 */
function activeConfig(stored: StoredAnalysis, shopId: string, auth: PrivateMonitorConfig): AnalysisConfig {
  const cameras = stored.config.cameras.filter(/** 原地更换地址也会让旧配置失效。 */ rule => {
    const hash = fingerprint(shopId, rule, auth);
    return !!hash && stored.bindings.get(rule.cameraId) === hash;
  });
  return { version: stored.config.version, cameras };
}

/** 读取当前经营者在本店可用的分析规则。 */
export function readAnalysisConfig(owner: string, shopId: string, auth: PrivateMonitorConfig): AnalysisConfig {
  return withShopDb(db => {
    const current = activeConfig(storedAnalysis(db, owner, shopId), shopId, auth);
    return { ...current, cameras: displayRules(db, owner, shopId, current.cameras) };
  });
}

/** 全量保存本店标定，规则变更才分配本店单调递增的修订，未修改的机位保留跟踪上下文。 */
export function saveAnalysisConfig(owner: string, shopId: string, auth: PrivateMonitorConfig, input: AnalysisConfig): AnalysisConfig {
  return monitorWrite(/** 版本与修订一起校验，未展示的停用来源保留原有标定。 */ db => {
    const stored = storedAnalysis(db, owner, shopId);
    const current = activeConfig(stored, shopId, auth);
    if (input.version !== current.version) throw new ShopError(409, "分析配置已更新，请重新载入后再保存。");
    const version = current.version + 1;
    const bindings = new Map<string, string>();
    const cameras = input.cameras.map(/** 逐路核对来源并检查客户端的旧修订。 */ rule => {
      const hash = fingerprint(shopId, rule, auth);
      if (!hash) {
        throw new ShopError(422, "机位已停用、来源变更或缺少指定码流。");
      }
      const prior = current.cameras.find(/** 旧修订由服务端保存，不能由客户端指定。 */ old => old.cameraId === rule.cameraId);
      if (rule.revision !== (prior?.revision ?? 0)) throw new ShopError(409, "机位规则或来源已更新，请重新标定。");
      bindings.set(rule.cameraId, hash);
      // 名称只影响展示，沿用原始规则让视觉进程保持订阅及统计上下文。
      if (prior) {
        const zones = rule.zones.map((z, i) => ({ ...z, label: prior.zones[i]?.label }));
        if (JSON.stringify(prior) === JSON.stringify({ ...rule, zones })) return prior;
      }
      return { ...rule, revision: version };
    });
    const retained = stored.config.cameras.filter(/** 保留清单中暂时停用的机位，避免其他机位保存时误删标定。 */ rule => {
      const hash = stored.bindings.get(rule.cameraId);
      if (!hash || !auth.sources.some(/** 核验稳定编号与来源一致。 */ s =>
        s.shopId === shopId && s.cameraId === rule.cameraId && s.id === rule.sourceId && !s.enabled)) return false;
      bindings.set(rule.cameraId, hash);
      return true;
    });
    cameraNames(db, owner, shopId, auth.sources.filter(s => s.shopId === shopId).map(s => s.cameraId),
      savedTree(db, owner, shopId), true);
    saveZoneNames(db, owner, shopId, cameras, input.cameras);
    writeAnalysis(db, owner, shopId, { config: { version, cameras: [...cameras, ...retained] }, bindings });
    return { version, cameras: displayRules(db, owner, shopId, cameras) };
  });
}
