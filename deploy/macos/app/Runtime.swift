/**
 * macOS 演示服务的程序目录、用户目录与子进程边界。
 * 不向子进程传递开发环境、全局 Node 选项或工作台之外的授权。
 */
import Foundation

/// 可向用户展示的启动错误，只使用预定义的提示。
struct LaunchIssue: Error {
    let message: String

    /// 保存已经去除凭证和运行参数的错误提示。
    init(_ message: String) { self.message = message }
}

/// 由正在运行的启动脚本写入，防止误开其他进程占用的端口。
struct RuntimeState: Decodable {
    let pid: Int32
    let lanUrl: String?
    let lanEnabled: Bool?
    let capabilities: [String: Bool]?
}

/// 菜单栏服务的安装位置、用户状态和子进程启动方式。
enum Runtime {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let support = home.appendingPathComponent("Library/Application Support/Agent Plaza")
    static let logs = home.appendingPathComponent("Library/Logs/Agent Plaza")
    static let login = URL(string: "http://127.0.0.1:3189/login")!
    static let health = URL(string: "http://127.0.0.1:3189/api/auth/session")!
    private static let resources = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources")
    private static let node = resources.appendingPathComponent("bin/node")
    private static let web = resources.appendingPathComponent("web")
    private static let script = "scripts/macos/launcher.mjs"

    /// 仅在启动器 PID 与状态文件一致时才采用网络地址。
    static func state(_ process: Process?) -> RuntimeState? {
        guard let current = process, current.isRunning,
              let data = try? Data(contentsOf: support.appendingPathComponent("state.json")),
              let state = try? JSONDecoder().decode(RuntimeState.self, from: data),
              state.pid == current.processIdentifier else { return nil }
        return state
    }

    /// 建立本人可访问的目录。互斥锁随进程关闭释放，包括异常退出。
    static func lock() throws -> FileHandle {
        for directory in [support, logs] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        }
        let path = support.appendingPathComponent("menu.lock").path
        let fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw LaunchIssue("无法创建 Agent Plaza 用户目录。") }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            close(fd)
            throw LaunchIssue("Agent Plaza 已在运行，请在菜单栏操作。")
        }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    /// 仅记录菜单栏事件及退出码。每份最多约 1 MiB，保留上一份，不记录进程参数或模型内容。
    static func record(_ event: String) {
        let path = logs.appendingPathComponent("service.log").path
        let fd = open(path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
        guard fd >= 0 else { return }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var statInfo = stat()
        guard fstat(fd, &statInfo) == 0, statInfo.st_uid == getuid(), statInfo.st_nlink == 1,
              statInfo.st_mode & S_IFMT == S_IFREG, statInfo.st_mode & 0o077 == 0 else { return }
        let date = ISO8601DateFormatter().string(from: Date())
        try? file.write(contentsOf: Data((date + "  " + event + "\n").utf8))
        if statInfo.st_size >= 1024 * 1024 { _ = rename(path, path + ".1") }
    }

    /// 为服务和短任务创建同一运行环境。只有服务进程需要调用模型。
    static func child(_ arguments: [String]) throws -> Process {
        var env = [
            "HOME": home.path, "USER": NSUserName(), "LOGNAME": NSUserName(),
            "PATH": resources.appendingPathComponent("bin").path + ":/usr/bin:/bin:/usr/sbin:/sbin",
            "LANG": "en_US.UTF-8", "TMPDIR": NSTemporaryDirectory()
        ]
        if arguments.first == "serve" {
            let credentials = try Credentials.load(from: support.appendingPathComponent("bootstrap.env"))
            for (key, value) in credentials { env[key] = value }
        }
        let process = Process()
        process.executableURL = node
        process.currentDirectoryURL = web
        process.arguments = [script] + arguments
        process.environment = env
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        return process
    }

    /// CI 在无窗口、无钥匙串的环境验收已安装应用，直接替换当前进程以便可靠停止。
    static func smoke() -> Never {
        guard chdir(web.path) == 0 else { exit(72) }
        let executable: String = node.path
        let arguments: [String] = [executable, script, "serve"]
        var argv: [UnsafeMutablePointer<CChar>?] = arguments.map { value in
            value.withCString { strdup($0) }
        }
        argv.append(nil)
        execv(executable, &argv)
        exit(71)
    }
}
