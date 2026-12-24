/** 安装固定版本的 MediaMTX，下载内容通过摘要校验后才提取网关及许可。 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";

const version = "v1.23.0";
/** @type {Record<string, [string, string]>} 平台对应的发布文件后缀和 SHA-256 摘要。 */
const releases = {
  "linux-x64": ["linux_amd64.tar.gz", "cd82c51ba450f2a495a54e3a2780c63cfe06fc2686ef453171b71759f1c30bbc"],
  "darwin-x64": ["darwin_amd64.tar.gz", "f40ff91d5ca13bc8e121e34b9f4c9bb77a813fbed42d00df801e195c7b5eb10d"],
  "darwin-arm64": ["darwin_arm64.tar.gz", "b1de2d7b13fa7c902c1bbd484f8ac90ff2b53cade58b1b893192aa734914b80a"],
  "win32-x64": ["windows_amd64.zip", "4bd2a2d5347c9644faa1479aacfb6bd7d376870f4b27a60de829ac8d3c5a1534"],
};

/** 不调用系统安装器，保留已安装的可执行文件直到新包验证完成。 */
async function install() {
  const release = releases[process.platform + "-" + process.arch];
  if (!release) throw new Error("当前平台请手动安装 " + version + " 并设置 MONITOR_MEDIAMTX_BIN");
  const [name, sha256] = release;
  const base = "https://github.com/bluenviron/mediamtx/releases/download/" + version;
  const response = await fetch(base + "/mediamtx_" + version + "_" + name, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error("下载失败 " + response.status);
  const data = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== sha256) throw new Error("网关安装包校验失败");
  const dir = join(homedir(), ".local/share/nfc-agent-plaza/mediamtx-" + version);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = await mkdtemp(join(dir, ".install-"));
  const binary = process.platform === "win32" ? "mediamtx.exe" : "mediamtx";
  const files = ["LICENSE", binary];
  try {
    if (name.endsWith(".zip")) {
      const archive = new AdmZip(data);
      for (const file of files) {
        const contents = archive.readFile(file);
        if (!contents) throw new Error("安装包缺少文件 " + file);
        await writeFile(join(tmp, file), contents);
      }
    } else {
      execFileSync("tar", ["-xzf", "-", ...files], { input: data, cwd: tmp });
      await chmod(join(tmp, binary), 0o700);
    }
    for (const file of files) await rename(join(tmp, file), join(dir, file));
    console.info("已安装 MediaMTX " + version);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

install().catch(error => {
  console.error("安装失败。%s", error.message);
  process.exitCode = 1;
});
