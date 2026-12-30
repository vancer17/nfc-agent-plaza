/** 小禾通话会话。凭据只在本机校验，跨异步生成的锁由数据库轮次承担，不保留进程级顾客状态。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { actionSchema, entrySchema, type A5Call, type A5Choice, type A5Entry, type A5Reply, type A5Store } from "@/domain/a5/types";
import { isShopAppOpen } from "@/domain/shops";
import { resolveAnonymousSession } from "@/server/anonymous-session";
import { resolveMerchantContext, sessionHash } from "@/server/merchant-context";
import { RequestError } from "@/server/request";
import { findShopByCard } from "@/server/shops/store";
import { managedShop, projectStore, releasedProfile, validateProfile, withManagerDb } from "./profile";

/** 客户端按通话分配轮次，应用以通话和轮次共同标识操作。 */
export const callSchema = z.object({ callId: z.uuid() }).strict();
export const interruptSchema = callSchema.extend({ turn: z.number().int().min(1).max(1_000_000) });
export const turnSchema = interruptSchema.extend({ action: actionSchema });

/** 单轮操作的已验证请求。 */
export type Turn = z.infer<typeof turnSchema>;

/** 一次通话只保留最近几轮问答、上次选择和最新界面，挂断即删除。 */
export interface Conversation {
  history: { question: string; reply: string }[];
  previous: A5Choice[];
  result: A5Reply;
}

/** 单次操作看到的不可变门店视图和最近一次成功提交的状态。 */
export interface Snapshot {
  store: A5Store;
  version: string;
  pointId: string;
  preview: boolean;
  conversation: Conversation;
  latest: number;
  active: boolean;
}

/** 复用门店仓储，用短事务隔离多台终端，不能跨网络请求持锁。 */
function callDb<T>(run: (db: DatabaseSync) => T): T {
  return withManagerDb(/** 幂等初始化会话和按店日额度。 */ (db): T => {
    db.exec(`CREATE TABLE IF NOT EXISTS a5_calls (
        id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), credential TEXT NOT NULL,
        entry TEXT NOT NULL, version TEXT NOT NULL, conversation TEXT NOT NULL,
        turn INTEGER NOT NULL DEFAULT 0, generating_until INTEGER NOT NULL DEFAULT 0,
        interrupted INTEGER NOT NULL DEFAULT 0, charges INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS a5_calls_shop ON a5_calls(shop_id,generating_until);
      CREATE INDEX IF NOT EXISTS a5_calls_expiry ON a5_calls(expires);
      CREATE TABLE IF NOT EXISTS a5_daily_turns (
        shop_id TEXT PRIMARY KEY REFERENCES shops(id), business_day TEXT NOT NULL, turns INTEGER NOT NULL
      )`);
    return run(db);
  });
}

/** 预览使用经营者登录态。真实访问独立签发匿名凭据，访客访问编号不具有授权能力。 */
function guest(db: DatabaseSync, request: Request, shopId: string, create: boolean) {
  return resolveAnonymousSession(db, request, { cookieName: "a5_call_" + shopId, path: "/api/a5", create });
}

/** 在写事务内校验预览身份，防止过期登录继续读取草稿。 */
function previewOwner(db: DatabaseSync, request: Request): string {
  const hash = sessionHash(request.headers);
  const row = hash && db.prepare(`SELECT u.owner_key FROM users u JOIN user_sessions s ON s.user_id=u.id
    WHERE s.token_hash=? AND s.expires_at>?`).get(hash, Date.now());
  if (!row) throw new RequestError(401, "请登录后再预览。");
  return String(row.owner_key);
}

/** 每一轮都重新查点位、门店开关和发布版本，旧回复不能带着过时事实继续播放。 */
function readEntry(db: DatabaseSync, request: Request, entry: A5Entry) {
  if ("preview" in entry) {
    const { shopId, pointId, profile } = entry.preview;
    const shop = managedShop(db, previewOwner(db, request), shopId);
    validateProfile(shop, profile);
    return { store: projectStore(shop, pointId, profile, true), pointId, version: "preview-" + shop.version, preview: true };
  }
  const shop = findShopByCard(db, entry.cardId);
  const point = shop?.cards.find(/** 卡号可能来自实体或线上门店。 */ card => card.cardId === entry.cardId.toUpperCase());
  if (!shop || !point || !isShopAppOpen(shop, "a5")) throw new RequestError(409, "该入口已变更或本店暂未开放接待。");
  const { profile, release } = releasedProfile(db, shop);
  return {
    store: projectStore(shop, point.pointId, profile, false), pointId: point.pointId,
    version: shop.version + "-" + release, preview: false,
  };
}

/** 创建独立通话并清理超时数据。草稿始终只允许同一登录会话访问。 */
export function openCall(request: Request, entry: A5Entry): {body: A5Call; cookie?: string} {
  if ("preview" in entry) resolveMerchantContext(request);
  return callDb(/** 一次校验接待范围并签发凭据。 */ db => {
    const { store, version, preview } = readEntry(db, request, entry);
    const { voiceEnabled, maxMinutes, apiKey } = getServerRuntimeConfig().ai.a5;
    const now = Date.now();
    db.prepare("DELETE FROM a5_calls WHERE expires<=?").run(now);
    const access = preview ? { owner: sessionHash(request.headers)!, cookie: undefined } : guest(db, request, store.shopId, true);
    const count = db.prepare("SELECT COUNT(*) AS n FROM a5_calls WHERE shop_id=? AND credential=?").get(store.shopId, access.owner);
    if (Number(count?.n) >= 12) throw new RequestError(429, "打开的通话较多，请先挂断其他页面。");
    const initial: Conversation = {
      history: [], previous: [],
      result: { turn: 0, reply: "", itemIds: [], selection: [], estimate: { knownFen: null, pendingIds: [] }, summary: null },
    };
    const callId = randomUUID();
    db.prepare(`INSERT INTO a5_calls(id,shop_id,credential,entry,version,conversation,expires)
      VALUES(?,?,?,?,?,?,?)`).run(callId, store.shopId, access.owner, JSON.stringify(entry), version,
      JSON.stringify(initial), now + maxMinutes * 60_000);
    return { body: { callId, store, voiceEnabled: voiceEnabled && !!apiKey }, cookie: access.cookie };
  });
}

/** 读取归属，挂断时即使门店关闭也允许删除自己的数据。 */
function ownedCall(db: DatabaseSync, request: Request, callId: string) {
  const row = db.prepare(`SELECT shop_id,credential,entry,version,conversation,turn,interrupted,generating_until
    FROM a5_calls WHERE id=? AND expires>?`).get(callId, Date.now());
  if (!row) throw new RequestError(410, "通话已结束，请重新接通。");
  const parsed = entrySchema.safeParse(JSON.parse(String(row.entry)));
  if (!parsed.success) throw new RequestError(409, "资料已更新，请重新接通小禾。");
  const entry = parsed.data;
  const owner = "preview" in entry ? sessionHash(request.headers) : guest(db, request, String(row.shop_id), false).owner;
  if (!owner || row.credential !== owner) throw new RequestError(403, "当前设备无法使用这次通话。");
  return { row, entry };
}

/** 只对仍处于同一次授权的会话返回本店状态。 */
function snapshot(db: DatabaseSync, request: Request, callId: string): Snapshot {
  const { row, entry } = ownedCall(db, request, callId);
  const info = readEntry(db, request, entry);
  if (info.version !== row.version || info.store.shopId !== row.shop_id) throw new RequestError(409, "资料已更新，请重新接通小禾。");
  return {
    ...info, latest: Number(row.turn), active: !row.interrupted,
    conversation: JSON.parse(String(row.conversation)),
  };
}

/** 通话结束立即删除本次状态，其他标签页不受影响。 */
export function closeCall(request: Request, callId: string): void {
  callDb(/** 只允许凭据持有人结束对应通话。 */ db => {
    ownedCall(db, request, callId);
    db.prepare("DELETE FROM a5_calls WHERE id=?").run(callId);
  });
}

/** 读取已提交状态，打断可先于被取消请求抵达。旧轮次的取消不能影响新轮次。 */
export function readState(request: Request, callId: string, interrupt?: number): A5Reply {
  return callDb(/** 同步撤销指定轮次的提交资格，保留最后一次成功的意向。 */ db => {
    const state = snapshot(db, request, callId);
    if (interrupt && interrupt >= state.latest) {
      db.prepare("UPDATE a5_calls SET turn=?,interrupted=1,generating_until=0 WHERE id=?").run(interrupt, callId);
    }
    return state.conversation.result;
  });
}

/** 语音服务只能使用仍授权的门店名、项目名和当前已确认的回答。 */
export function authorizeAudio(request: Request, callId: string, type: "asr" | "tts", turn?: number) {
  return callDb(/** 预览内容及客户回答绝不加入公开播报缓存。 */ db => {
    const { store, preview, pointId, version, latest, active, conversation: { result } } = snapshot(db, request, callId);
    if (type === "tts" && (!active || turn !== latest || turn !== result.turn || !result.reply)) {
      throw new RequestError(409, "这条回复已失效。");
    }
    return {
      shopId: store.shopId, pointId, version, preview, turn: result.turn, reply: result.reply,
      names: [store.name, ...store.items.map(/** 只提交已公开的名称。 */ item => item.name)],
      publicReplies: preview ? [] : [store.introduction, store.guidance, store.pointDetail,
        ...store.faqs.map(/** 仅商家原文可以缓存。 */ faq => faq.answer)].filter(Boolean),
    };
  });
}

/** 店内请求按北京时间换日，失败或中断也计入已发生成本。 */
function charge(db: DatabaseSync, shopId: string, callId: string, now: number): void {
  const { maxTurns, maxConcurrent, dailyTurns } = getServerRuntimeConfig().ai.a5;
  const count = db.prepare(`SELECT COUNT(*) AS n FROM a5_calls WHERE shop_id=? AND id<>?
    AND generating_until>? AND expires>?`).get(shopId, callId, now, now);
  if (Number(count?.n) >= maxConcurrent) throw new RequestError(429, "小禾正在接待其他顾客，请稍后再试。");
  const charged = db.prepare("UPDATE a5_calls SET charges=charges+1 WHERE id=? AND charges<?").run(callId, maxTurns);
  if (!charged.changes) throw new RequestError(429, "本次通话已达到问答上限，可以继续查看门店资料。");
  const day = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  const daily = db.prepare(`INSERT INTO a5_daily_turns(shop_id,business_day,turns) VALUES(?,?,1)
    ON CONFLICT(shop_id) DO UPDATE SET business_day=excluded.business_day,
      turns=CASE WHEN business_day=excluded.business_day THEN turns+1 ELSE 1 END
    WHERE business_day<>excluded.business_day OR turns<?`).run(shopId, day, dailyTurns);
  if (!daily.changes) throw new RequestError(429, "本店今日智能问答已达上限，请咨询店员。");
}

/** 预约本次操作序号，重复提交已完成的最后一轮直接返回旧结果，无需再次请求模型。 */
export function beginTurn(request: Request, input: Turn): Snapshot {
  return callDb(/** 仅新一轮可以取代旧一轮，按需计入生成额度。 */ db => {
    const { callId, turn, action } = input;
    const state = snapshot(db, request, callId);
    if (turn === state.latest && turn === state.conversation.result.turn) return state;
    if (turn <= state.latest) throw new RequestError(499, "这轮接待已被打断或正在处理。");
    let deadline = 0;
    if (action.kind === "ask") {
      const now = Date.now();
      charge(db, state.store.shopId, callId, now);
      deadline = now + getServerRuntimeConfig().ai.a5.timeoutMs;
    }
    db.prepare("UPDATE a5_calls SET turn=?,interrupted=0,generating_until=? WHERE id=?").run(turn, deadline, callId);
    return state;
  });
}

/** 生成前和提交时复核授权。中途关店、撤卡、换资料或插话都会拒绝旧轮次。 */
export function confirmTurn(request: Request, input: Turn, conversation?: Conversation): void {
  callDb(/** 确认当前版本后才提交结果。 */ db => {
    const state = snapshot(db, request, input.callId);
    if (input.turn !== state.latest || !state.active) throw new RequestError(499, "本次回复已停止。");
    if (conversation) {
      request.signal.throwIfAborted();
      db.prepare("UPDATE a5_calls SET conversation=?,generating_until=0 WHERE id=?").run(JSON.stringify(conversation), input.callId);
    }
  });
}

/** 处理网络错误、超时和浏览器断开；只释放本轮额度，不覆盖其他标签页或后续请求。 */
export function failTurn(input: Turn): void {
  callDb(/** 未提交意向直接丢弃。 */ db => {
    db.prepare("UPDATE a5_calls SET interrupted=1,generating_until=0 WHERE id=? AND turn=?").run(input.callId, input.turn);
  });
}
