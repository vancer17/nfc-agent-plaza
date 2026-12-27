/** macOS 应用主入口。无窗口验收只启动随包 Web 服务，不访问钥匙串或登录项。 */
import AppKit

umask(0o077)
if CommandLine.arguments.dropFirst().first == "--smoke" { Runtime.smoke() }
if CommandLine.arguments.dropFirst().first == "--check-bootstrap" {
    do {
        try Credentials.checkBootstrap(Runtime.support.appendingPathComponent("bootstrap.env"))
        exit(0)
    } catch {
        // 不将私有字段、输入内容或系统钥匙串错误写入日志。
        fputs("安装凭证自检失败，请检查样例文件和临时钥匙串。\n", stderr)
        exit(1)
    }
}

// Cocoa 的命令行入口已在主线程。同步进入主执行器，避免在启动事件循环前异步切换。
MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = DemoMenu()
    application.setActivationPolicy(.accessory)
    application.delegate = delegate
    withExtendedLifetime(delegate) { application.run() }
}
