/** 门店匿名会员卡的凭据、首次答案与可修改偏好；与经营者、私人作品的身份独立。 */
import { randomUUID } from "node:crypto";
import { resolveAnonymousSession } from "@/server/anonymous-session";
import type { DatabaseSync } from "node:sqlite";
import {
  memberRules, type MemberAnswers, type MemberCard, type MemberResponse, type MemberRules,
} from "@/domain/a3/member";
import { isShopAppOpen, type ShopConfig } from "@/domain/shops";
import { RequestError } from "@/server/request";
import { findShopByCard, withShopDb } from "@/server/shops/store";
import type { StoreVisitSource } from "@/server/shops/activity";

export interface MemberRecord {
  id: string;
  shopId: string;
  cardId: string;
  pointLabel: string;
  source?: StoreVisitSource;
  joinedAt: string;
  updatedAt: string;
  first: MemberAnswers;
  current: MemberAnswers;
}
interface Choices {
  ruleVersion: string;
  frequencyId: string;
  preferenceId: string;
}

export type MemberChange =
  | { kind: "join"; answers: Choices }
  | { kind: "edit"; answers: Choices; revision: number };

/** 用门店及凭据摘要做唯一约束，首次加入的来源不随后续编辑而改变。 */
function memberDb<T>(run: (db: DatabaseSync) => T): T {
  return withShopDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS a3_members (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), credential TEXT NOT NULL,
      first_card TEXT NOT NULL, first_point_label TEXT NOT NULL, joined_at TEXT NOT NULL,
      first_answers TEXT NOT NULL, current_answers TEXT NOT NULL, updated_at TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1), UNIQUE(shop_id, credential)
    );
    CREATE INDEX IF NOT EXISTS a3_members_shop_joined ON a3_members(shop_id, joined_at);`);
    return run(db);
  });
}

/** 入会凭据只关联有限期会话；失效不会删除已经提交的门店业务记录。 */
function memberCredential(db: DatabaseSync, request: Request, shopId: string, create: boolean) {
  const { owner, cookie } = resolveAnonymousSession(db, request, {
    cookieName: "a3_member_" + shopId, path: "/api/a3/cards", create,
  });
  return { digest: owner, cookie };
}

function resolveAnswers(rules: MemberRules, input: Choices): MemberAnswers {
  if (rules.version !== input.ruleVersion) throw new RequestError(409, "本店入会问题已更新，请重新载入后确认。");
  const frequency = rules.frequency.options.find(option => option.id === input.frequencyId);
  const preference = rules.preference.options.find(option => option.id === input.preferenceId);
  if (!frequency || !preference) throw new RequestError(422, "请从本店的两道问题中各选一项。");
  return { ruleVersion: rules.version, frequency, preference };
}

const columns = "id, shop_id, first_card, first_point_label, joined_at, first_answers, current_answers, updated_at, revision";
type Row = Record<string, unknown>;

function publicCard(row: Row): MemberCard {
  return {
    id: String(row.id), firstPointLabel: String(row.first_point_label),
    joinedAt: String(row.joined_at), updatedAt: String(row.updated_at), revision: Number(row.revision),
    current: JSON.parse(String(row.current_answers)) as MemberAnswers,
  };
}

/** 一次写事务内检查点位、开放状态、规则及客户所见版本，重复投递不重复建卡。 */
export function memberAtPoint(card: string, request: Request, change?: MemberChange): { body: MemberResponse; cookie?: string } {
  return memberDb(db => {
    if (change) db.exec("BEGIN IMMEDIATE");
    try {
      const code = card.toUpperCase();
      const shop = findShopByCard(db, code);
      const point = shop?.cards.find(entry => entry.cardId === code);
      if (!shop || !point) throw new RequestError(404, "找不到这个入会点位。");
      if (!isShopAppOpen(shop, "a3")) throw new RequestError(change ? 409 : 404, "门店暂未开放碰入会。");
      const rules = memberRules(shop.merchant.category);
      const { digest, cookie } = memberCredential(db, request, shop.merchant.id, !change);
      const query = db.prepare("SELECT " + columns + " FROM a3_members WHERE shop_id=? AND credential=?");
      let row = query.get(shop.merchant.id, digest);
      if (change) {
        const answers = JSON.stringify(resolveAnswers(rules, change.answers));
        const now = new Date().toISOString();
        if (change.kind === "join") {
          if (!row) {
            db.prepare(`INSERT INTO a3_members
              (id, shop_id, credential, first_card, first_point_label, joined_at, first_answers, current_answers, updated_at, revision)
              VALUES (?,?,?,?,?,?,?,?,?,1)`).run(randomUUID(), shop.merchant.id, digest, code, point.pointLabel, now, answers, answers, now);
          } else if (row.first_answers !== answers) {
            throw new RequestError(409, "这张会员卡已经开通，请重新载入后修改偏好。");
          }
        } else {
          if (!row) throw new RequestError(409, "本次会话还没有这家店的入会凭证，请重新载入。");
          if (row.current_answers !== answers) {
            if (row.revision !== change.revision) throw new RequestError(409, "会员卡已在其他页面更新，请重新载入后修改。");
            db.prepare("UPDATE a3_members SET current_answers=?, updated_at=?, revision=revision+1 WHERE id=?")
              .run(answers, now, String(row.id));
          }
        }
        row = query.get(shop.merchant.id, digest);
        db.exec("COMMIT");
      }
      return { body: { rules, member: row ? publicCard(row) : null }, cookie };
    } catch (error) {
      if (change && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** 经营界面传入已经由经营上下文限定的门店；停用或移除点位的历史仍可追溯。 */
export function readMemberRecords(shops: readonly ShopConfig[], window?: { start: string; end: string }): MemberRecord[] {
  if (!shops.length) return [];
  return memberDb(db => {
    const bounds = window ? " AND joined_at>=? AND joined_at<?" : "";
    const args = window ? [window.start, window.end] : [];
    const query = db.prepare("SELECT " + columns + `, CASE WHEN EXISTS(
      SELECT 1 FROM shop_storefront_entries e WHERE e.shop_id=a3_members.shop_id AND e.card=a3_members.first_card
      ) THEN 'store_link' ELSE 'point' END AS source FROM a3_members WHERE shop_id=?` + bounds + " ORDER BY joined_at DESC, id");
    return shops.flatMap(shop => query.all(shop.merchant.id, ...args).map(row => ({
      id: String(row.id), shopId: String(row.shop_id), cardId: String(row.first_card), pointLabel: String(row.first_point_label),
      source: row.source as StoreVisitSource,
      joinedAt: String(row.joined_at), updatedAt: String(row.updated_at),
      first: JSON.parse(String(row.first_answers)) as MemberAnswers,
      current: JSON.parse(String(row.current_answers)) as MemberAnswers,
    }))).sort((a, b) => b.joinedAt.localeCompare(a.joinedAt) || a.id.localeCompare(b.id));
  });
}
