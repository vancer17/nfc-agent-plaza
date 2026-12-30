// @vitest-environment node
/** B1 推荐问题在真实 SQLite 上核对空库、完整统计区间、跨店隔离与对外材料。 */
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { starterQuestionsSchema } from "@/domain/b1/chat-copy";
import { groupScopeKey } from "./group-snapshot";
import { starterContext } from "./starter-context";

const now = new Date("2026-12-08T03:20:00.000Z");

/** 用北京时间周一、周二的记录覆盖完整小时与完整自然日，加入不同归属的门店及私有原文。 */
function seed(db: DatabaseSync): void {
  db.exec(`CREATE TABLE shops(id TEXT PRIMARY KEY, owner TEXT, config TEXT);
    CREATE INDEX shops_owner ON shops(owner);
    INSERT INTO shops VALUES ('first', 'owner', '{"name":"私有店名","address":"门店地址"}'),
      ('second','owner','{}'), ('third','other','{}');
    CREATE TABLE store_visits(id TEXT PRIMARY KEY, shop TEXT, opened TEXT, point TEXT);
    CREATE INDEX visits_shop_opened_iso ON store_visits(shop,strftime('%Y-%m-%dT%H:%M:%fZ',opened));
    INSERT INTO store_visits VALUES ('v1','first','2026-12-08 02:59:59','私有点位'),
      ('v2','second','2026-12-08 03:00:00','当小时点位'),
      ('v3','third','2026-12-07 00:00:00','他店点位'),
      ('v4','second','2026-12-06 15:59:59','上周点位');
    CREATE TABLE a3_members(shop_id TEXT, joined_at TEXT);
    CREATE INDEX a3_members_shop_joined ON a3_members(shop_id, joined_at);
    INSERT INTO a3_members VALUES ('first','2026-12-07T16:00:00.000Z'),
      ('second','2026-12-06T16:00:00.000Z');
    CREATE TABLE store_feedback(shop TEXT, visit TEXT, payload TEXT);
    CREATE INDEX feedback_shop_submitted ON store_feedback(shop,json_extract(payload,'$.submitted'));
    INSERT INTO store_feedback VALUES ('second','v4','{"submitted":"2026-12-07T15:59:59.000Z","text":"私有反馈"}');
    CREATE TABLE a1_task_starts(shop TEXT, visit TEXT, started TEXT);
    CREATE INDEX a1_task_shop_start ON a1_task_starts(shop,started);
    INSERT INTO a1_task_starts VALUES ('third','v3','2026-12-07T00:00:00.000Z');`);
}

/** 即使生成服务暂不可用，仍能给用户两组可直接发送的简短问题。 */
function checkQuestions(questions: string[]): void {
  expect(starterQuestionsSchema.parse(questions)).toHaveLength(6);
}

it("本店推荐只使用完整小时和自然日内的类别，切换统计周期时更新",
  /** 同一小时和当天的新记录还不能由经营工具查询，向文案模型只交付类别。 */
  (): void => {
    using db = new DatabaseSync(":memory:");
    seed(db);
    const first = starterContext(db, "owner", "first", "week", now);
    expect(JSON.parse(first.input)).toEqual({
      可提问方向: expect.stringContaining("账单"),
      范围: "单店", 周期: "本周截至诊断时刻", 当前时段: "周初", 期间有记录的类别: ["点位页面访问次数"],
    });
    expect(first.questions[0]).toContain("点位");
    expect(first.questions.join("")).not.toContain("会员卡");
    checkQuestions(first.questions);
    const second = starterContext(db, "owner", "second", "week", now);
    expect(second.questions[0]).toContain("会员卡");
    expect(second.questions[1]).toContain("反馈");
    const prior = starterContext(db, "owner", "second", "lastWeek", now);
    expect(JSON.parse(prior.input)).toMatchObject({ 周期: "上周整周", 期间有记录的类别: ["点位页面访问次数"] });
    expect(prior.questions[0]).toContain("上周");
  },
);

it("跨店只探测当前经营者的资料，不提供单店上传建议或暴露原文和数值",
  /** 他店独有的评价任务不能进入当前集合，经营者切换后则按新归属选题。 */
  (): void => {
    using db = new DatabaseSync(":memory:");
    seed(db);
    const group = starterContext(db, "owner", groupScopeKey("owner", ["first", "second"]), "week", now);
    expect(JSON.parse(group.input)).toEqual({
      可提问方向: expect.stringContaining("跨店"),
      范围: "所有门店", 周期: "本周截至诊断时刻", 当前时段: "周初",
      期间有记录的类别: ["点位页面访问次数", "新会员卡数量", "顾客反馈提交次数"],
    });
    expect(group.questions.join("")).not.toMatch(/上传|账单|评价任务|地图|图片/u);
    checkQuestions(group.questions);
    const other = starterContext(db, "other", "third", "week", now);
    expect(other.questions[1]).toContain("评价任务");
    expect(other.input).not.toContain("顾客反馈");
  },
);

it("空库和缺索引的历史库直接提供经营行动、表格准备类问题",
  /** 没有可用来源时依然能提问，查不到资料不预设经营下降。 */
  (): void => {
    using db = new DatabaseSync(":memory:");
    const empty = starterContext(db, "owner", "first", "week", now);
    expect(empty.questions.join("")).toContain("账单");
    checkQuestions(empty.questions);
    seed(db);
    db.exec("DROP INDEX visits_shop_opened_iso");
    expect(starterContext(db, "owner", "first", "week", now)).toEqual(empty);
    const weekend = starterContext(db, "owner", "first", "week", new Date("2026-12-11T16:00:00Z"));
    expect(weekend.questions.join("")).toContain("周末");
    expect(weekend.input).toContain("新会员卡数量");
  },
);
