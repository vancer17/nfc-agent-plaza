/**
 * 菜单栏服务管理。所有服务与任务状态由主线程变更。
 * 备份、恢复、重置和网络开关均等待主进程退出，避免同时读写 SQLite。
 */
import AppKit
import CoreImage
import ServiceManagement
import UniformTypeIdentifiers

/// 用户操作和关闭请求的串行入口，同时负责服务健康检测与失败节流。
@MainActor
final class DemoMenu: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private var instanceLock: FileHandle?
    private var server: Process?
    private var replay: Process?
    private var job: Process?
    private var pending: String?
    private var quitting = false
    private var failures = 0
    private var began = Date()
    private var ready = false
    private var status = "准备启动"
    private var showOnReady = true
    private var retry: DispatchWorkItem?
    private let session = URLSession(configuration: .ephemeral)

    /// 首次启动持有用户级锁，配置菜单并打开服务。
    func applicationDidFinishLaunching(_ notification: Notification) {
        do { instanceLock = try Runtime.lock() } catch {
            warn(error)
            NSApp.terminate(nil)
            return
        }
        item.button?.image = NSImage(systemSymbolName: "storefront", accessibilityDescription: "Agent Plaza")
        item.button?.toolTip = "Agent Plaza"
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        item.menu = menu
        start()
    }

    /// 从 Finder 再次启动时打开已有工作台，不重复运行后台进程。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if ready { openDashboard() }
        else if server == nil && job == nil && pending == nil { showOnReady = true; start() }
        return true
    }

    /// 用户退出、注销或重启时先停止子进程，等待尚未完成的原子数据操作。
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        retry?.cancel()
        if server == nil && job == nil && replay == nil { return .terminateNow }
        quitting = true
        if let current = server, current.isRunning { current.terminate() }
        if let running = replay, running.isRunning { running.terminate() }
        return .terminateLater
    }

    /// 最后一个子进程退出后通知 AppKit 结束程序。
    private func finishQuit() {
        if quitting && server == nil && job == nil && replay == nil { NSApp.reply(toApplicationShouldTerminate: true) }
    }

    /// 打开时读取最新进程与登录项状态，不保留上次运行的过期网络地址。
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let idle = job == nil && pending == nil && !quitting
        let state = Runtime.state(server)
        let lan = state?.lanEnabled ?? false
        let running = server != nil || retry != nil
        /// 添加一个带本地目标的菜单项，标题直接显示当前允许的操作。
        func add(_ title: String, _ action: Selector?, _ enabled: Bool = true, checked: Bool = false) {
            let entry = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            entry.target = self
            entry.isEnabled = enabled && action != nil
            entry.state = checked ? .on : .off
        }
        add("Agent Plaza · " + status, nil)
        add("打开工作台", #selector(openDashboard), ready && idle)
        add("手机访问二维码", #selector(showQR), idle && ready && state?.lanUrl != nil)
        add("允许手机访问", #selector(toggleLAN), idle && state != nil, checked: lan)
        add("在访达中显示手机信任证书", #selector(showCertificate), lan && idle)
        menu.addItem(.separator())
        add(running ? "停止服务" : "启动服务", #selector(toggleServer), idle)
        add("重新启动服务", #selector(restart), idle && running)
        add("登录时自动启动", #selector(toggleLogin), true, checked: SMAppService.mainApp.status == .enabled)
        menu.addItem(.separator())
        add(replay == nil ? "回放监控视频…" : "结束监控回放", #selector(toggleReplay), idle)
        add("检查服务状态", #selector(showStatus))
        add("编辑扩展配置…", #selector(settings), idle)
        add("查看运行日志", #selector(viewLogs))
        menu.addItem(.separator())
        add("备份演示快照…", #selector(backup), idle && replay == nil)
        add("恢复演示快照…", #selector(restore), idle && replay == nil)
        add("重置演示数据…", #selector(reset), idle && replay == nil)
        menu.addItem(.separator())
        add("关于 Agent Plaza", #selector(about))
        add("退出 Agent Plaza", #selector(quit), !quitting)
    }

    /// 创建主进程。手动重试从零开始，连续异常最多自动重启三次。
    private func start() {
        guard server == nil, job == nil, pending == nil, !quitting else { return }
        retry?.cancel()
        retry = nil
        ready = false
        status = "正在启动"
        Runtime.record(status)
        do {
            let child = try Runtime.child(["serve"])
            child.terminationHandler = { [weak self] process in
                DispatchQueue.main.async { self?.ended(process) }
            }
            try child.run()
            server = child
            began = Date()
            probe(child)
        } catch {
            status = "启动失败"
            warn(error)
        }
    }

    /// 按当前进程判定就绪状态。服务尚未写入状态时，不向占用相同端口的其他进程发请求。
    private func probe(_ child: Process) {
        guard child === server, child.isRunning, !quitting, pending == nil else { return }
        if Runtime.state(child) == nil {
            report(child, healthy: false)
            return
        }
        let request = URLRequest(url: Runtime.health, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
        session.dataTask(with: request) { [weak self] _, response, _ in
            let success = (response as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { self?.report(child, healthy: success) }
        }.resume()
    }

    /// 健康检查成功后再开启浏览器；停止时忽略迟到的响应。
    private func report(_ child: Process, healthy: Bool) {
        guard child === server, pending == nil, !quitting else { return }
        ready = healthy
        let current = healthy ? "运行中" : (Date().timeIntervalSince(began) < 30 ? "正在启动" : "服务暂无响应")
        if status != current { Runtime.record(current) }
        status = current
        item.button?.toolTip = "Agent Plaza · " + status
        if healthy && showOnReady { showOnReady = false; openDashboard() }
        DispatchQueue.main.asyncAfter(deadline: .now() + (healthy ? 10 : 1)) { [weak self] in
            self?.probe(child)
        }
    }

    /// 退出回调区分手动操作和崩溃，只有意外退出触发指数退避。
    private func ended(_ child: Process) {
        guard child === server else { return }
        Runtime.record("服务退出，状态码 \(child.terminationStatus)")
        server = nil
        ready = false
        if quitting { finishQuit(); return }
        if pending != nil { performPending(); return }
        if Date().timeIntervalSince(began) >= 90 { failures = 0 }
        failures += 1
        if failures > 3 {
            status = "启动失败"
            warn(LaunchIssue("服务连续退出。请检查端口 3189、扩展配置和运行日志后重新启动。"))
            return
        }
        status = "等待自动重启"
        let retryStart = DispatchWorkItem { [weak self] in self?.start() }
        retry = retryStart
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(2 << (failures - 1)), execute: retryStart)
    }

    /// 保留一项管理操作，先请求服务优雅关闭，避免快照复制尚未落盘的数据。
    private func request(_ action: String) {
        guard pending == nil, job == nil, !quitting else { return }
        retry?.cancel()
        retry = nil
        failures = 0
        pending = action
        ready = false
        if let current = server {
            status = "正在停止"
            if current.isRunning { current.terminate() }
        } else { performPending() }
    }

    /// 已停止的服务可安全执行维护任务。失败后保留用户状态并显示日志入口。
    private func performPending() {
        guard let command = pending else { return }
        pending = nil
        if command == "stop" { status = "已停止"; return }
        if command == "restart" { start(); return }
        status = "正在处理"
        Runtime.record("开始操作 " + command)
        do {
            let child = try Runtime.child([command])
            child.terminationHandler = { [weak self] process in
                DispatchQueue.main.async { self?.maintenanceFinished(process, command: command) }
            }
            try child.run()
            job = child
        } catch { warn(error); start() }
    }

    /// 任务退出后重启服务。备份、恢复等需要显式告知完成状态。
    private func maintenanceFinished(_ process: Process, command: String) {
        guard process === job else { return }
        Runtime.record("操作 \(command) 退出，状态码 \(process.terminationStatus)")
        job = nil
        if quitting { finishQuit(); return }
        start()
        if process.terminationStatus != 0 { warn(LaunchIssue("未完成操作，请检查运行日志。")); return }
        if let result = ["backup": "演示快照已保存", "restore": "已恢复演示快照", "reset": "演示数据已重置"][command] {
            alert(result, "工作台服务正在重新启动。")
        }
    }

    /// 在本机打开登录入口，保留首个账号必须从回环直连创建的校验。
    @objc private func openDashboard() { NSWorkspace.shared.open(Runtime.login) }

    /// 手动启动或停止服务同时取消待执行的自动重试。
    @objc private func toggleServer() {
        if server != nil || retry != nil { request("stop") }
        else { failures = 0; showOnReady = true; start() }
    }

    /// 重新读取配置及当前登录用户的钥匙串凭证。
    @objc private func restart() { request("restart") }

    /// 切换局域网访问。首次开放前确认当前连接的是受信任的网络。
    @objc private func toggleLAN() {
        guard let state = Runtime.state(server) else { return }
        if state.lanEnabled == true { request("lan-off") }
        else if alert("允许同一局域网的手机访问？", "请先在本机完成账号注册，并确认连接的是可信网络。服务会重新启动。", action: "允许") {
            request("lan-on")
        }
    }

    /// 只对当前服务公布的 HTTPS 地址编码，私钥和工作台会话不参与二维码生成。
    @objc private func showQR() {
        guard let value = Runtime.state(server)?.lanUrl, value.hasPrefix("https://"),
              let filter = CIFilter(name: "CIQRCodeGenerator") else {
            warn(LaunchIssue("未找到有效的手机访问地址，请检查网络连接。"))
            return
        }
        filter.setValue(Data(value.utf8), forKey: "inputMessage")
        guard let output = filter.outputImage else { return }
        let scale = floor(240 / output.extent.width)
        let code = output.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let bitmap = CIContext().createCGImage(code, from: code.extent) else { return }
        let view = NSImageView(frame: NSRect(x: 0, y: 0, width: 264, height: 264))
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor.white.cgColor
        view.imageScaling = .scaleNone
        view.image = NSImage(cgImage: bitmap, size: code.extent.size)
        alert("手机扫码访问", "请连接同一网络。首次使用前，请将本机的 ca.pem 安装并信任到测试手机。\n\n" + value, accessory: view)
    }

    /// 在访达中定位公用证书，避免直接打开钥匙串或自动更改设备信任设置。
    @objc private func showCertificate() {
        NSWorkspace.shared.activateFileViewerSelecting([Runtime.support.appendingPathComponent("lan/ca.pem")])
    }

    /// 更新用户登录项；系统要求确认时打开 macOS 登录项设置。
    @objc private func toggleLogin() {
        let service = SMAppService.mainApp
        do {
            if service.status == .enabled { try service.unregister() }
            else if service.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
            else {
                try service.register()
                if service.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
            }
        } catch { warn(LaunchIssue("无法修改登录项，请检查系统设置中的登录项权限。")) }
    }

    /// 文件选择器仅提交用户主动选择的视频路径，回放进程独立启动本机标定页面。
    @objc private func toggleReplay() {
        if let current = replay {
            if current.isRunning { current.terminate() }
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.title = "选择需要分析的监控视频"
        panel.allowedContentTypes = [.movie, .video]
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let child = try Runtime.child(["replay", url.path])
            child.terminationHandler = { [weak self] process in
                DispatchQueue.main.async { self?.replayFinished(process) }
            }
            try child.run()
            Runtime.record("回放任务已启动")
            replay = child
        } catch { warn(error) }
    }

    /// 正常结束或手动终止不打断演示，失败时提示查看日志。
    private func replayFinished(_ process: Process) {
        guard replay === process else { return }
        Runtime.record("回放任务退出，状态码 \(process.terminationStatus)")
        replay = nil
        if quitting { finishQuit(); return }
        if process.terminationReason == .exit && process.terminationStatus != 0 {
            warn(LaunchIssue("回放未能完成，请检查视频格式与运行日志。"))
        }
    }

    /// 只报告本地健康响应与本次启动的配置状态，避免自动调用按量计费的云服务。
    @objc private func showStatus() {
        var lines = ["本机工作台 · " + status]
        if let current = Runtime.state(server) {
            lines.append("手机访问 · " + (current.lanUrl != nil ? "已开启" :
                (current.lanEnabled == true ? "等待局域网连接" : "未开启")))
            if let flags = current.capabilities {
                let items = [("text", "文本生成"), ("vision", "图片理解"), ("reply", "评价回复"),
                             ("video", "连镜出片"), ("diagnosis", "经营诊断"), ("replay", "监控回放")]
                for (key, title) in items {
                    if let active = flags[key] { lines.append(title + " · " + (active ? "已配置" : "未配置")) }
                }
                lines.append("\n仅检查服务配置，未调用云端模型。")
            }
        }
        alert("服务状态", lines.joined(separator: "\n"))
    }

    /// 使用纯文本编辑器打开用户配置，不修改安装目录或打包资源。
    @objc private func settings() {
        let config = Runtime.support.appendingPathComponent("settings.json")
        NSWorkspace.shared.open([config], withApplicationAt: URL(fileURLWithPath: "/System/Applications/TextEdit.app"),
                                configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
    }

    /// 打开用户专属日志目录。
    @objc private func viewLogs() { NSWorkspace.shared.open(Runtime.logs) }

    /// 覆盖已存在的演示快照前须由用户主动确认。
    @objc private func backup() {
        if alert("保存当前演示快照？", "将覆盖上一份本地快照。备份期间工作台会暂停服务。", action: "保存") { request("backup") }
    }

    /// 恢复后保留当前机器配置，业务数据替换为备份时的状态。
    @objc private func restore() {
        if alert("恢复上一次演示快照？", "快照之后新增的门店、任务和素材将被替换。", action: "恢复") { request("restore") }
    }

    /// 重置是独立的破坏性操作，不能由普通安装或升级触发。
    @objc private func reset() {
        if alert("清空本机演示数据？", "将清除本机账号、门店、任务和素材。请确认已完成备份。", action: "清空数据") { request("reset") }
    }

    /// 使用原生关于面板展示实际安装版本。
    @objc private func about() {
        NSApp.activate(ignoringOtherApps: true)
        NSApp.orderFrontStandardAboutPanel(nil)
    }

    /// 统一走 AppKit 的优雅退出处理。
    @objc private func quit() { NSApp.terminate(nil) }

    /// 只显示可公开的故障说明，不打印传入进程的参数、凭证或底层错误。
    private func warn(_ error: Error) {
        let detail = (error as? LaunchIssue)?.message ?? "请检查程序安装、用户目录权限和运行日志。"
        Runtime.record(detail)
        alert("Agent Plaza", detail)
    }

    /// 含确认操作的对话框默认选中取消，避免误触回车导致清空本机数据。
    @discardableResult
    private func alert(_ title: String, _ detail: String, action: String? = nil, accessory: NSView? = nil) -> Bool {
        let panel = NSAlert()
        panel.messageText = title
        panel.informativeText = detail
        panel.accessoryView = accessory
        panel.addButton(withTitle: action == nil ? "好" : "取消")
        if let action { panel.addButton(withTitle: action) }
        NSApp.activate(ignoringOtherApps: true)
        return panel.runModal() == .alertSecondButtonReturn
    }
}
