// @vitest-environment node
/**
 * 验证工厂私有 Unix 连接、进程回收及出站授权。指定原生程序时通过真实沙箱运行合成模型回合。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createProvider, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { startFactorySandbox } from "../../../deploy/app-factory/sandbox.mts";
import { factoryAgentConfig } from "../../config/factory-agent";
import { respond } from "../../test/b1-responses";
import * as native from "../b1/app-server";
import { planFactory } from "./agent";

it("只在私有目录启用独占沙箱，拒绝错误配置、重复启动和非套接字控制文件",
  /** 模拟异常停止的遗留监听文件，确保新实例只回收已失效的套接字。 */
  async (): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "factory-")), shutdown = new AbortController();
    const path = join(dir, "control.sock"), stale = join(dir, "stale.sock");
    try {
      vi.stubEnv("FACTORY_CODEX_BINARY", "/bin/codex");
      vi.stubEnv("FACTORY_RESPONSES_API_KEY", "offline");
      vi.stubEnv("FACTORY_SANDBOX_DIR", "relative");
      expect(factoryAgentConfig()).toBeNull();
      vi.stubEnv("FACTORY_SANDBOX_DIR", dir);
      expect(factoryAgentConfig()).toMatchObject({ sandboxDir: dir });
      expect(factoryAgentConfig()).not.toHaveProperty("binary");
      await chmod(dir, 0o755);
      await expect(startFactorySandbox(dir, shutdown.signal)).rejects.toThrow(/独占/);
      await chmod(dir, 0o700);
      await writeFile(path, "");
      await expect(startFactorySandbox(dir, shutdown.signal)).rejects.toThrow(/占用/);
      await rm(path);
      const previous = createServer();
      await once(previous.listen(path), "listening");
      await rename(path, stale);
      await previous[Symbol.asyncDispose]();
      await rename(stale, path);
      await startFactorySandbox(dir, shutdown.signal);
      await expect(startFactorySandbox(dir, shutdown.signal)).rejects.toThrow(/已在运行/);
    } finally {
      vi.unstubAllEnvs();
      shutdown.abort();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("只绑定轮次内的代理，正确拆分首包、限制并发并在断连时清理进程",
  /** 用真实子进程回显双向管道，验证无效首部和符号链接不能触发启动。 */
  async (): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "factory-")), shutdown = new AbortController();
    const path = join(dir, "control.sock"), round = await mkdtemp(join(dir, "b1-app-"));
    const provider = createServer(), socket = join(round, "provider.sock");
    const launch = vi.spyOn(native, "launchAppServer").mockImplementation(
      /** 保持进程存活直到桥接端明确终止，避免依赖标准输入自然结束。 */
      () => spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout); setInterval(() => {}, 1000)"]),
    );
    try {
      await startFactorySandbox(dir, shutdown.signal);
      await symlink(path, socket);
      for (const name of ["../control.xx", basename(round)]) {
        const bad = createConnection(path);
        bad.write(name);
        await once(bad, "close");
      }
      expect(launch).not.toHaveBeenCalled();
      await rm(socket);
      await once(provider.listen(socket), "listening");
      const stream = createConnection(path);
      stream.write(basename(round).slice(0, 4));
      await once(stream, "connect");
      stream.write(basename(round).slice(4) + "hello");
      expect((await once(stream, "data"))[0].toString()).toBe("hello");
      expect(launch).toHaveBeenCalledWith("/opt/codex/codex", socket);
      const child = launch.mock.results[0].value;
      const pending = createConnection(path);
      await once(pending, "connect");
      const extra = createConnection(path);
      await once(extra, "close");
      const closed = once(child, "close");
      stream.destroy();
      await closed;
      expect(child.signalCode).toBe("SIGKILL");
      pending.destroy();
    } finally {
      shutdown.abort();
      await provider[Symbol.asyncDispose]();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

const binary = process.env.B1_CODEX_BINARY;
it.skipIf(!binary)("原生沙箱通过工厂图片和工具续答，并在每次真实出站前检查授权",
  /** 固定 Codex 程序只改为本机安装路径，保持原生启动命令、网络和文件隔离。 */
  async (): Promise<void> => {
    if (!binary) throw new Error("缺少原生 Codex 路径");
    const dir = await mkdtemp(join(tmpdir(), "factory-")), shutdown = new AbortController();
    const launch = native.launchAppServer;
    vi.spyOn(native, "launchAppServer").mockImplementation(
      /** 仅在测试中将容器约定的程序路径转换为本机路径。 */
      (_binary: string, socket: string) => launch(binary, socket),
    );
    const bodies: string[] = [];
    const server = createProvider(
      /** 本机合成首轮建单工具调用与最终答复，不读取任何真实模型凭据。 */
      (request: IncomingMessage, response: ServerResponse): void => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data",
          /** 记录合成用户材料以核对图像仍在授权范围内。 */
          (chunk: string): void => { body += chunk; },
        );
        request.on("end",
          /** 续答只提交简短完结语，工具结构由原生线程发回工厂。 */
          (): void => { bodies.push(body); respond(response, bodies.length !== 2, "propose_draft", { kind: "laundry" }); },
        );
      },
    );
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("未启动合成模型");
      await startFactorySandbox(dir, shutdown.signal);
      vi.stubEnv("FACTORY_CODEX_BINARY", undefined);
      vi.stubEnv("FACTORY_SANDBOX_DIR", dir);
      vi.stubEnv("FACTORY_RESPONSES_URL", "http://127.0.0.1:" + address.port);
      vi.stubEnv("FACTORY_RESPONSES_API_KEY", "test-only");
      const bytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#fff" } }).jpeg().toBuffer();
      const input = { prompt: "登记衣物", file: new File([new Uint8Array(bytes)], "test.jpg"), signal: shutdown.signal };
      await expect(planFactory(input)).resolves.toMatchObject({ kind: "laundry" });
      expect(bodies).toHaveLength(2);
      for (const body of bodies) expect(body).toContain("data:image/jpeg;base64,");
      let calls = 0;
      await expect(planFactory({ ...input,
        /** 续答前撤销授权，模型只能收到首个请求。 */
        authorize(): void { if (++calls > 1) throw new Error("已撤权"); },
      })).rejects.toMatchObject({ status: 502 });
      expect(calls).toBe(2);
      expect(bodies).toHaveLength(3);
      expect(await readdir(dir)).toEqual(["control.sock"]);
    } finally {
      vi.unstubAllEnvs();
      shutdown.abort();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000,
);
