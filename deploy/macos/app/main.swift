/** macOS 应用主入口。无窗口验收只启动随包 Web 服务，不访问钥匙串或登录项。 */
import AppKit

umask(0o077)
if CommandLine.arguments.dropFirst().first == "--smoke" { Runtime.smoke() }

let application = NSApplication.shared
let delegate = DemoMenu()
application.setActivationPolicy(.accessory)
application.delegate = delegate
application.run()
