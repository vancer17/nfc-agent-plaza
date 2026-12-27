/**
 * 演示版的私有凭证只在当前用户的钥匙串中持久化。
 * 安装器预置的文件通过校验并完整回读后才清除，错误消息不包含凭证内容。
 */
import Foundation
import Security

/// 安装包中携带的服务端凭证与浏览器地图凭证，不继承开发机的其他授权。
enum Credentials {
    /// 使用账户和服务名定位当前登录用户的一条通用密码。
    private static func key(_ service: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "demo-bootstrap"
        ]
    }

    /// 从登录钥匙串读取原始值；只有全新空白安装允许没有条目。
    private static func stored(_ key: [String: Any]) throws -> Data? {
        var request = key
        request[kSecReturnData as String] = true
        var answer: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &answer)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = answer as? Data else {
            throw LaunchIssue("无法读取演示凭证，请解锁登录钥匙串并授权访问。")
        }
        return data
    }

    /// 通过已打开的文件描述符检查属主、权限及长度，不跟随符号链接。
    private static func bootstrap(_ url: URL) throws -> Data? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw LaunchIssue("无法读取安装凭证，请检查当前用户权限。") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0,
              info.st_mode & S_IFMT == S_IFREG, info.st_size <= 65536,
              let data = try file.read(upToCount: 65537), data.count == Int(info.st_size) else {
            throw LaunchIssue("请检查安装凭证是否为本人专用的非空文件。")
        }
        return data
    }

    /// 只解析两项原始单行值，忽略空行，不执行 shell、替换或变量展开。
    private static func fields(_ data: Data) throws -> [String: String] {
        guard let text = String(data: data, encoding: .utf8), !text.contains("\0") else {
            throw LaunchIssue("安装凭证编码无效，请重新安装。")
        }
        var values: [String: String] = [:]
        for line in text.split(whereSeparator: \.isNewline) {
            let pair = line.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2, ["ALIBABA_API_KEY", "B1_BAIDU_MAP_AK"].contains(String(pair[0])),
                  values[String(pair[0])] == nil, !pair[1].isEmpty else {
                throw LaunchIssue("安装凭证格式无效，请重新安装。")
            }
            values[String(pair[0])] = String(pair[1])
        }
        guard values["ALIBABA_API_KEY"] != nil else { throw LaunchIssue("安装凭证未包含模型授权。") }
        return values
    }

    /// 将输入凭证保存至指定条目。安装器可能同时完成更新，只移除已导入的同一份输入。
    private static func save(_ data: Data, from url: URL, into key: [String: Any]) throws {
        let change = [kSecValueData as String: data]
        var status = SecItemUpdate(key as CFDictionary, change as CFDictionary)
        if status == errSecItemNotFound {
            var entry = key
            entry[kSecValueData as String] = data
            status = SecItemAdd(entry as CFDictionary, nil)
        }
        guard status == errSecSuccess, try stored(key) == data, try bootstrap(url) == data else {
            throw LaunchIssue("演示凭证未能存入钥匙串。请检查授权后重新启动服务。")
        }
        try FileManager.default.removeItem(at: url)
    }

    /// 首装或升级时导入私有配置；无预置文件的验证包允许无凭证启动。
    static func load(from url: URL) throws -> [String: String] {
        let entry = key("com.nfcagentplaza.demo")
        if let data = try bootstrap(url) {
            let values = try fields(data)
            try save(data, from: url, into: entry)
            return values
        }
        guard let data = try stored(entry) else { return [:] }
        return try fields(data)
    }

    /// 无窗口打包验收仅接受指定的两项假值，以一次性条目检查导入和重启读取，不接触演示条目。
    static func checkBootstrap(_ url: URL) throws {
        let fixture = ["ALIBABA_API_KEY": "ci-demo-alibaba", "B1_BAIDU_MAP_AK": "ci-demo-baidu"]
        guard let data = try bootstrap(url), try fields(data) == fixture else {
            throw LaunchIssue("缺少指定的安装校验样例。")
        }
        let entry = key("com.nfcagentplaza.verify." + UUID().uuidString)
        defer { SecItemDelete(entry as CFDictionary) }
        try save(data, from: url, into: entry)
        guard !FileManager.default.fileExists(atPath: url.path), let read = try stored(entry), try fields(read) == fixture else {
            throw LaunchIssue("未能回读安装校验样例。")
        }
    }
}
