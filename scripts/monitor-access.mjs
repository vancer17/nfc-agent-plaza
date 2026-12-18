#!/usr/bin/env node
/** 本机登记门店网关。安装任务和独立演示仍从受控终端获取一次性配对码。 */
import { parseArgs } from "node:util";
import { localAccounts } from "../src/server/account/database.ts";
import { bindMonitor, issueGrant, monitorConfig, revokeGrant, unbindMonitor } from "../src/server/monitor/access.ts";

/** 读取显式通道清单和独立的热力、管理权限，默认只允许看画面。 */
function run() {
  const config = monitorConfig();
  if (!config) throw new Error("未配置可信站点或私有目录");
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      shop: { type: "string" },
      edge: { type: "string" },
      gateway: { type: "string" },
      socket: { type: "string" },
      channels: { type: "string" },
      minutes: { type: "string" },
      heat: { type: "boolean" },
      manage: { type: "boolean" },
      operate: { type: "boolean" },
      install: { type: "boolean" },
    },
  });
  if (positionals.length === 2 && positionals[0] === "revoke") {
    console.log(revokeGrant(config, positionals[1]) ? "授权已撤销" : "未找到授权");
    return;
  }
  if (positionals.length !== 1) throw new Error("操作无效");
  const shop = values.shop ?? "";
  if (positionals[0] === "unbind" && shop) {
    console.log(unbindMonitor(config, shop) ? "门店已解绑" : "未找到门店绑定");
    return;
  }
  const source = {
    shop,
    edgeShop: values.edge ?? "",
    gateway: values.gateway ?? "",
    socket: values.socket ?? "",
    channels: values.channels?.split(",") ?? [],
    heat: !!values.heat,
    manage: !!values.manage,
    operate: !!values.operate,
    install: !!values.install,
  };
  if (positionals[0] === "bind" && values.minutes === undefined) {
    bindMonitor(config, source);
    console.log("门店监控已绑定", shop, "通道数", source.channels.length);
    return;
  }
  if (positionals[0] !== "issue") throw new Error("操作无效");
  if (!source.install && localAccounts()) throw new Error("工作台账号模式请使用 bind");
  const grant = issueGrant(config, source, Number(values.minutes ?? 30));
  console.log("授权编号", grant.id, " · 仅在可信站点配对", config.origin);
  if (values.install) console.log("单路取景入口", config.origin + "/ops/camera-tasks/" + values.shop);
  console.log("一次性配对码（5 分钟内有效，勿转发）", grant.code);
}
try {
  run();
} catch {
  console.error("请以 Web 服务账号检查 MERCHANT_ACCESS_DIR、MERCHANT_ORIGIN 及授权参数。");
  console.error("本地账号模式用 bind 登记门店。issue 仅用于安装取景或独立演示。");
  console.error("bind --shop ID --edge KEY --gateway KEY --socket PATH --channels a,b [--heat] [--manage] [--operate]");
  console.error("unbind --shop ID");
  console.error(
    "issue --shop ID --edge KEY --gateway KEY --socket PATH --channels a,b [--minutes 30] [--heat] [--manage] [--operate] [--install]",
  );
  console.error("revoke 授权编号");
  process.exitCode = 1;
}
