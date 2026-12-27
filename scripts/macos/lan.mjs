/** macOS 顾客 HTTPS 入口。只在主动开启时绑定一个私网地址，管理端始终使用本地回环。 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID, X509Certificate } from "node:crypto";

/** 选择本机的私有网络地址。@param {string} preferred 指定网卡地址 @returns {string} 局域网 IPv4 */
export function address(preferred) {
  const choices = [];
  for (const devices of Object.values(networkInterfaces())) {
    for (const item of devices ?? []) {
      if (item.family === "IPv4" && !item.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(item.address)) {
        choices.push(item.address);
      }
    }
  }
  if (preferred && choices.includes(preferred)) return preferred;
  if (!preferred && choices.length) return choices[0];
  throw new Error("请连接演示局域网并检查 lanAddress。");
}

/** 本机持有独立签发凭据。手机只接收公开的 ca.pem，换网后无需更换信任根。
 * @param {string} dir 私有证书目录 @param {string} host 实际监听地址
 * @returns {{key:Buffer,cert:Buffer}} 本次服务身份 */
function certificate(dir, host) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  /** 调用系统工具，私钥只写入本人目录。@param {string[]} args 子命令参数 @returns {void} */
  function openssl(args) {
    execFileSync("/usr/bin/openssl", args, { cwd: dir, stdio: "ignore" });
  }
  const ca = join(dir, "ca.pem");
  if (!existsSync(ca) || Date.parse(new X509Certificate(readFileSync(ca)).validTo) < Date.now() + 86400000) {
    writeFileSync(join(dir, "root.cnf"), [
      "[req]", "distinguished_name=dn", "prompt=no", "x509_extensions=root",
      "[dn]", "CN=Agent Plaza Local " + randomUUID().slice(0, 8), "[root]",
      "basicConstraints=critical,CA:true,pathlen:0", "keyUsage=critical,keyCertSign,cRLSign", "subjectKeyIdentifier=hash",
    ].join("\n") + "\n");
    openssl(["req", "-x509", "-newkey", "rsa:3072", "-nodes", "-sha256", "-days", "1825",
      "-config", "root.cnf", "-keyout", "ca.key", "-out", "ca.pem"]);
  }
  writeFileSync(join(dir, "server.cnf"), [
    "basicConstraints=critical,CA:false", "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth", "subjectAltName=IP:" + host,
  ].join("\n") + "\n");
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-sha256", "-subj", "/CN=" + host,
    "-keyout", "server.key", "-out", "server.csr"]);
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
    "-CAcreateserial", "-days", "90", "-sha256", "-extfile", "server.cnf", "-out", "server.pem"]);
  return { cert: readFileSync(join(dir, "server.pem")), key: readFileSync(join(dir, "server.key")) };
}

/** 按原始路径限制顾客路由，阻止编码、反斜杠、内部重写和工作台请求。
 * @param {string} path 请求路径 @returns {boolean} 是否向本地服务转发 */
export function publicPath(path) {
  if (!/^\/[A-Za-z0-9_./~-]*$/u.test(path) || path.includes("//") || path.split("/").includes("..")) return false;
  return /^\/(?:s|t|images|a2|_next\/static|api\/(?:a2|a3|stores|shop-map|shop-photos|shop-visits|vision))\//u.test(path) ||
    /^\/(?:agents\/(?:experience-assistant|tap-video|tap-member)|api\/generate|favicon\.ico)$/u.test(path);
}

/** 转发白名单内的顾客数据流，不携带管理会话、转发头或内部路由标头。
 * @param {string} home 数据根目录 @param {string} ip 选定网卡 @param {number} port 本机工作台
 * @param {number} [listenPort] 测试使用临时端口
 * @returns {Promise<{server:import("node:https").Server,origin:string}>} 顾客入口与服务句柄 */
export async function startLan(home, ip, port, listenPort = 3190) {
  let host = "";
  let origin = "";
  const server = createServer(certificate(join(home, "lan"), ip),
    /** 每个连接都核对服务地址和提交来源。 */ (req, res) => {
      const path = req.url?.split("?")[0] || "";
      if (req.headers.host !== host || req.headers.origin && req.headers.origin !== origin ||
        (!publicPath(path) && path !== "/") || !["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"].includes(req.method ?? "")) {
        res.writeHead(403).end();
        return;
      }
      if (path === "/") {
        res.writeHead(302, { location: "/agents/experience-assistant" }).end();
        return;
      }
      /** @type {import('node:http').OutgoingHttpHeaders} */
      const headers = { host, "x-forwarded-host": host, "x-forwarded-proto": "https", "x-forwarded-for": req.socket.remoteAddress };
      for (const key of ["accept", "accept-language", "content-type", "content-length", "origin", "range",
        "sec-fetch-site", "if-none-match", "user-agent", "rsc", "next-router-state-tree", "next-router-prefetch",
        "next-router-segment-prefetch", "next-url", "purpose", "sec-purpose"]) {
        if (req.headers[key]) headers[key] = req.headers[key];
      }
      headers.cookie = (req.headers.cookie || "").split(/;\s*/u)
        .filter(/** 只允许匿名会话。 */ part => /^(?:a2_device|a3_member_[\w-]+)=/u.test(part)).join("; ");
      const target = request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers },
        /** 保持图片、视频与流式生成原样返回。 */ upstream => {
          res.writeHead(upstream.statusCode || 502, upstream.headers);
          upstream.pipe(res);
        });
      target.on("error", /** 服务退出时结束转发。 */ () => res.destroy());
      res.on("close", /** 顾客取消生成时中止上游。 */ () => target.destroy());
      req.pipe(target);
    });
  server.listen(listenPort, ip);
  await once(server, "listening");
  const endpoint = server.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("手机服务启动失败");
  host = ip + ":" + endpoint.port;
  origin = "https://" + host;
  return { server, origin };
}
