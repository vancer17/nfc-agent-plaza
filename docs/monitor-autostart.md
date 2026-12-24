# 门店主机登录后自动启动监控

同一用户可分别托管媒体网关 `gateway` 和分析服务 `vision`。停止分析后，监控台仍从网关播放视频。停止网关会中断预览和分析取流。工作台 Web 服务沿用原有启动方式。

## 登记前

1. 用门店日常登录的账户，在项目根目录按[监控台配置](merchant-monitor.md)完成视频源、模型及依赖安装。使用 Node.js 24。不要用其他账户代为注册。
2. 将工作台共用的 `SHOP_DATA_DIR` 写入项目根目录的 `.env.local`。分析默认使用项目内的 `.venv`。使用外部 Python 或自行安装的 MediaMTX 时，分别设置 `MONITOR_PYTHON` 或 `MONITOR_MEDIAMTX_BIN`。这些路径使用绝对路径，登录任务不依赖终端里的虚拟环境或启动脚本。
3. 分别在两个终端执行 `npm run monitor:gateway` 和 `npm run monitor:vision`，确认预览、分析可用。登记前用 Ctrl+C 停止手动启动的两个进程，避免争用端口。

## 启动与检查

```sh
npm run monitor:autostart -- enable all --dry-run
npm run monitor:autostart -- enable all
```

预览只输出将登记的程序、参数或系统任务定义。可以在任意开发机加 `--dry-run --platform darwin` 或 `--dry-run --platform win32` 查看对应格式，显示的路径取自运行命令的机器。实际登记只能在目标系统上执行。

登记后立即发起启动，后续由系统在当前用户登录时启动。两个任务各自固定 Node 可执行文件和脚本的绝对路径，以项目根目录为工作目录，由 Node 在启动时读取 `.env.local`。任务定义和命令行里不写入环境文件内容、监控访问码或视频源地址。修改配置、升级 Node 或移动项目后，重新对受影响的服务执行 `enable`，会替换并重启该服务。

| 系统 | 任务与失败重试 | 检查方法 |
| --- | --- | --- |
| macOS | 用户目录 `~/Library/LaunchAgents/` 下的两个 `com.nfc-agent-plaza.monitor.*.plist`。配置为持续运行，反复退出时由 launchd 按 30 秒间隔节流。 | 在终端运行 `launchctl print "gui/$(id -u)/com.nfc-agent-plaza.monitor.vision"`，查看运行状态和上次退出码。将 `vision` 换成 `gateway` 可检查网关。 |
| Windows | 任务计划程序库根目录下的 `com.nfc-agent-plaza.monitor.gateway-<SID>`、`com.nfc-agent-plaza.monitor.vision-<SID>`，使用当前账户的交互登录令牌。失败后每分钟重试一次，最多 30 次，达到上限后可重新登记。 | 在任务计划程序中检查当前用户的两项任务、上次运行结果和历史记录。 |

登记成功仅代表系统接收了启动请求。请在监控台验证视频连续播放、客流更新，再单独停启 `vision` 验证预览仍然可用。主机进入休眠、关机或用户注销期间无法保证持续统计。

## 停止与回退

```sh
npm run monitor:autostart -- disable vision
npm run monitor:autostart -- enable vision
```

用 `gateway` 可单独管理网关。用 `npm run monitor:autostart -- disable all` 停止并移除两项托管后，即可回到前台手动启动方式。移除托管不删除私有配置、模型或统计库。若其中一项登记失败，检查另一项状态后单独重试或移除。

系统机制见 [Apple 用户级 LaunchAgent 文档](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) 和 [Microsoft 计划任务设置](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset)。
