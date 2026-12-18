#!/usr/bin/env node
/** 本机安装与升级。初始化链接仅在受信安装终端交付，凭据放在 URL 片段中，不写入访问日志。 */
import { localConfig, prepareInstallation, upgradeInstallation } from "../src/server/account/database.ts";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--upgrade")) {
  console.error("用法  node scripts/account-setup.mjs [--upgrade]");
  process.exitCode = 1;
} else {
  try {
    if (args.length) {
      upgradeInstallation();
      console.log("工作台账号库升级完成。");
    } else {
      const { origin } = localConfig();
      const code = prepareInstallation();
      console.log("工作台初始化入口", origin + "/login#setup=" + code);
      console.log("备用初始化码（15 分钟有效）", code);
    }
  } catch {
    console.error(args.length ? "账号库升级失败。请检查现有安装、目录权限和站点配置。" :
      "初始化未签发。请检查工作台是否已初始化、MERCHANT_ORIGIN 及 MERCHANT_ACCESS_DIR 的配置和权限。");
    process.exitCode = 1;
  }
}
