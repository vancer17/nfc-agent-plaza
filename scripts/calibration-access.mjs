#!/usr/bin/env node
/** 现场人员从本机受信终端为正式工作台成员签发单机位标定任务。链接只有定位信息，开通后仍须登录。 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { atomic, localConfig, withAccounts } from "../src/server/account/database.ts";
import { CalibrationGrantError, issueCalibration, revokeCalibration } from "../src/server/monitor/calibration-grants.ts";

/** 从本机配置加载站点和门店库，显式选择授权用途和有效期，输出任务地址或撤销结果。@returns {void} */
function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      shop: { type: "string" }, channel: { type: "string" }, user: { type: "string" }, founder: { type: "boolean" },
      publish: { type: "boolean" }, publisher: { type: "string" }, maintenance: { type: "boolean" },
      minutes: { type: "string" }, resume: { type: "string" },
    },
  });
  const { origin } = localConfig();
  if (positionals.length === 2 && positionals[0] === "revoke" && !Object.keys(values).length) {
    const changed = withAccounts(/** @param {import("node:sqlite").DatabaseSync} db 账号库。@returns {boolean} */ (db) =>
      atomic(db, /** 仅撤销本站指定任务。@returns {boolean} */ () => revokeCalibration(db, origin, positionals[1])));
    console.log(changed ? "标定任务已撤销" : "未找到有效任务");
    return;
  }
  if (positionals.length !== 1 || positionals[0] !== "issue") throw new Error("无效操作");
  const shop = values.shop ?? "";
  const shops = resolve(process.env.SHOP_DATA_DIR || ".shop-data", "shops.sqlite");
  const id = withAccounts(/** @param {import("node:sqlite").DatabaseSync} db 账号库。@returns {string} */ (db) =>
    atomic(db, /** 本机任务授权与审计原子写入。@returns {string} */ () => issueCalibration(db, origin, shops, {
      shop, channel: values.channel ?? "", user: values.user, founder: !!values.founder,
      publish: !!values.publish, publisher: values.publisher, maintenance: !!values.maintenance,
      minutes: Number(values.minutes ?? 30), resume: values.resume,
    })));
  console.log("标定任务", id);
  console.log(origin + "/ops/camera-tasks/" + shop + "/calibration/" + id);
}
try {
  run();
} catch (error) {
  if (error instanceof CalibrationGrantError) console.error(error.message);
  else console.error("请核对本机站点、账号库、门店库、门店通道及成员权限。签发和撤销均须使用 Web 服务账号。");
  console.error("issue --shop ID --channel KEY (--user 登录名或ID | --founder) [--publish | --publisher 管理员] [--maintenance] [--minutes 1至480] [--resume 原任务号]");
  console.error("revoke 任务号");
  process.exitCode = 1;
}
