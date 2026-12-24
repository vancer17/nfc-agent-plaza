/** 监控进程的用户登录托管。只安装 Node 入口，不读取 .env.local、监控密钥或视频地址。 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "../..");

/** @typedef {{ label: string, args: string[], enable: boolean, preview: boolean }} Job 单项安装操作。 */

/**
 * 把程序路径等文本编码为 plist 的字符串节点。
 * @param {string} value 单个原始参数。
 * @returns {string} XML 字符串。
 */
function plistString(value) {
  return "<string>" + value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</string>";
}

/**
 * 在当前图形登录域替换或卸载单个 LaunchAgent，失败后由 launchd 节流重启。
 * @param {Job} job 仅影响当前服务。
 * @returns {void}
 */
function macOS({ label, args, enable, preview }) {
  const dir = join(homedir(), "Library/LaunchAgents");
  const file = join(dir, label + ".plist");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key>${plistString(label)}
  <key>ProgramArguments</key><array>${[process.execPath, ...args].map(plistString).join("")}</array>
  <key>WorkingDirectory</key>${plistString(root)}
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
</dict></plist>`;
  if (preview) {
    console.info(enable ? plist : `bootout ${label} • 删除 ${file}`);
    return;
  }
  const domain = `gui/${userInfo().uid}`;
  const target = `${domain}/${label}`;
  const ctl = "/bin/launchctl";
  const options = { timeout: 20_000, stdio: /** @type {const} */ ("ignore") };
  execFileSync(ctl, ["print", domain], options);
  if (spawnSync(ctl, ["print", target], options).status === 0) {
    execFileSync(ctl, ["bootout", target], options);
  }
  if (!enable) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, plist, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  execFileSync(ctl, ["enable", target], options);
  execFileSync(ctl, ["bootstrap", domain, file], options);
}

/**
 * 注册只在当前账户交互登录时运行的计划任务。安装参数用独立变量传给 PowerShell，
 * 让含有空格、引号或美元符号的路径不参与脚本解析。
 * @param {Job} job 仅影响当前账户 SID 下的指定服务。
 * @returns {void}
 */
function windows({ label, args, enable, preview }) {
  const params = {
    PLAZA_JOB_NODE: process.execPath,
    PLAZA_JOB_DIR: root,
    PLAZA_JOB_ARGS: args.map(/** @param {string} value 单个 Windows 参数。 */ value => `"${value}"`).join(" "),
  };
  const script = String.raw`$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$task = @{ TaskName = ('${label}-' + $me.User.Value); TaskPath = '\' }
$old = Get-ScheduledTask @task -ErrorAction SilentlyContinue
if ($old -and $old.State -eq 'Running') { Stop-ScheduledTask @task }
` + (enable ? `$action = New-ScheduledTaskAction -Execute $env:PLAZA_JOB_NODE -WorkingDirectory $env:PLAZA_JOB_DIR -Argument $env:PLAZA_JOB_ARGS
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me.Name
$principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 30 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask @task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask @task` : "if ($old) { Unregister-ScheduledTask @task -Confirm:$false }");
  if (preview) {
    if (enable) console.info(JSON.stringify(params, null, 2));
    console.info(script);
    return;
  }
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, ...params }, timeout: 30_000, stdio: "inherit", windowsHide: true,
  });
}

/** 校验命令行后按服务分别执行，预览跨平台方案时禁止任何系统写操作。 @returns {void} */
function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { "dry-run": { type: "boolean" }, platform: { type: "string" } },
  });
  const [operation, target] = positionals;
  const preview = values["dry-run"] ?? false;
  const platform = values.platform ?? process.platform;
  if (positionals.length !== 2 || !["enable", "disable"].includes(operation) ||
      !["gateway", "vision", "all"].includes(target) || !["win32", "darwin"].includes(platform) ||
      (!preview && values.platform !== undefined)) {
    throw new Error("用法：enable|disable gateway|vision|all [--dry-run [--platform darwin|win32]]");
  }
  const enable = operation === "enable";
  if (enable && !preview && !process.versions.node.startsWith("24.")) throw new Error("请使用 Node.js 24 注册服务");
  for (const name of target === "all" ? ["gateway", "vision"] : [target]) {
    const args = ["--env-file-if-exists=.env.local", join(root, "scripts/monitor", name + ".mjs")];
    if (name === "vision") args.push("service");
    const install = platform === "darwin" ? macOS : windows;
    install({ label: "com.nfc-agent-plaza.monitor." + name, args, enable, preview });
    if (!preview) console.info("%s 登录托管已%s", name, enable ? "登记" : "移除");
  }
}

try {
  main();
} catch (error) {
  console.error("监控托管操作失败。%s", error instanceof Error ? error.message : "请检查用户权限");
  process.exitCode = 1;
}
