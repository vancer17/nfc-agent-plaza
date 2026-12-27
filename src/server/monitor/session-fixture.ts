/** 仅供监控接口测试。临时库中直接准备经营者与设备登录，路由走实际会话检查。 */
import { randomBytes, randomUUID } from "node:crypto";
import { digest, SESSION_COOKIE } from "@/server/merchant-context";
import { withShopDb } from "@/server/shops/database";

export function loginFixture(owner: string) {
  const token = randomBytes(32).toString("hex");
  const sessionId = randomUUID();
  const now = Date.now();
  withShopDb(db => {
    db.prepare(`INSERT OR IGNORE INTO users
      (id,username,display_name,owner_key,content_owner,password_hash,recovery_hash,created_at)
      VALUES(?,?,?,?,?,'test','test',?)`).run(owner, owner, owner, owner, owner, now);
    db.prepare(`INSERT INTO user_sessions(id,user_id,token_hash,device_name,created_at,last_active_at,expires_at)
      VALUES(?,?,?,'test',?,?,?)`).run(sessionId, owner, digest(token), now, now, now + 3600000);
  });
  return { cookie: SESSION_COOKIE + "=" + token, sessionId };
}

export function revokeFixture(cookie: string) {
  withShopDb(db => db.prepare("DELETE FROM user_sessions WHERE token_hash=?").run(digest(cookie.split("=")[1])));
}
