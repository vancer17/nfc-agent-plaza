/** 服务端统一配置入口。业务模块只读取校验后的运行配置，环境变量负责密钥与兼容覆盖。 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const modelConfigSchema = z
  .object({
    /** 非敏感供应商基础地址。 */
    baseUrl: z.string().url().optional(),
    /** 非敏感模型名称。 */
    model: z.string().trim().min(1).optional(),
  })
  .strict();

/** 单店或跨店资料连接。导出文件和快照套接字仅允许由部署方指定绝对路径。 */
export const hostBindingSchema = z.strictObject({
  datasourceId: z.string().trim().min(1),
  dataFile: z.string().refine(isAbsolute),
  socket: z.string().refine(isAbsolute).optional(),
});

/** 经营资料与门店、门店组的绑定。供迁移校验与运行时选择复用。 */
export const hostBindingsSchema = z.strictObject({
  shops: z.record(z.string().min(1), hostBindingSchema).optional(),
  groups: z.record(z.string().min(1), hostBindingSchema).optional(),
});

/** 连镜的逻辑模型键同时用于渠道注册、验收和业务建单。 */
const aliases = {
  /** 分镜导演的服务内标识。 */
  textAlias: "a2-vision",
  /** 带文字及参考图的成片模型标识。 */
  videoAlias: "wan3.0-video",
} as const;

const generationSchema = z.strictObject({
  /** 视觉模型与视频模型分开配置，名称来自供应商。 */
  visionModel: z.string().trim().min(1),
  videoModel: z.string().trim().min(1),
  /** 百炼原生视频接口不使用文本兼容路径。 */
  videoBaseUrl: z.string().url(),
  /** 独立的百炼视觉接口，省略时沿用百炼文本连接。 */
  visionBaseUrl: z.string().url().optional(),
});

/** 挂载到容器的非敏感 YAML 配置契约，缺省值保持现有单机运行行为。 */
export const plazaConfigFileSchema = z
  .object({
    storage: z
      .object({
        /** 门店数据库与上传文件目录。 */
        shopDataDir: z.string().trim().min(1).optional(),
        /** A2 内容工作台私有数据目录。 */
        a2DataDir: z.string().trim().min(1).optional(),
        /** A2 抠图运行时目录。 */
        a2CutoutRuntime: z.string().trim().min(1).optional(),
        /** OpenChatCut A2 程序目录。 */
        a2OccHome: z.string().trim().min(1).optional(),
        /** A2 连镜生成服务的私有 env 文件路径。 */
        lianjingEnvFile: z.string().trim().min(1).optional(),
      })
      .strict()
      .default({}),
    ai: z
      .object({
        /** A1 到店评价模型连接。 */
        a1: modelConfigSchema.extend({
          /** 生成超时须短于浏览器的取消时间。 */
          timeoutMs: z.number().int().min(1000).max(7500).optional(),
        }).default({}),
        /** A2 出片需要连镜，独立于本地剪辑意图。 */
        a2Generation: generationSchema.optional(),
        /** A2 剪辑意图模型；未填写时沿用 A1。 */
        a2Edit: modelConfigSchema.default({}),
        /** B1 经营诊断模型；未填写时沿用 A1。 */
        b1: modelConfigSchema.default({}),
        /** B1 现场照片视觉模型；未填写时沿用 A1。 */
        b1Vision: modelConfigSchema.default({}),
        /** B2 评价回复模型；未填写时沿用 A1。 */
        b2: modelConfigSchema.extend({
          timeoutMs: z.number().int().min(1000).max(60000).optional(),
          maxSteps: z.number().int().min(2).max(6).optional(),
        }).default({}),
      })
      .strict()
      .default({ a1: {}, a2Edit: {}, b1: {}, b1Vision: {}, b2: {} }),
    b1: z
      .object({
        /** QwenPaw-Data Host 的本机或隧道地址。 */
        hostUrl: z.string().url().optional(),
        /** 单店数据源使用的门店标识。 */
        hostShopId: z.string().min(1).optional(),
        /** 远端经营资料标识。 */
        hostDatasourceId: z.string().min(1).optional(),
        /** 主机侧快照数据库。 */
        hostDataFile: z.string().refine(isAbsolute).optional(),
        /** 本地上传代理的监听套接字。 */
        hostSnapshotSocket: z.string().refine(isAbsolute).optional(),
        /** 多门店及门店组的显式授权。 */
        hostBindings: hostBindingsSchema.optional(),
        /** 记忆服务所属门店。 */
        remeShopId: z.string().min(1).optional(),
        /** SSH 客户端的非敏感转发策略。 */
        sshConfig: z.string().trim().min(1).optional(),
        /** 由快照代理负责校验具体监听器和接收端字段。 */
        snapshot: z.strictObject({ sockets: z.record(z.string(), z.record(z.string(), z.unknown())) }).optional(),
        /** ReMe 本地记忆服务端口。 */
        remePort: z.coerce.number().int().min(1).max(65535).optional(),
      })
      .strict()
      .default({}),
    maps: z
      .object({
        /** 没有国内地图密钥时是否允许 Photon 备用检索。 */
        osmFallback: z.boolean().default(true),
        /** 公开 OSRM 步行路由仅允许显式演示开启。 */
        osmDemoRouting: z.boolean().default(false),
        /** 可选自建 Photon 地址。 */
        photonUrl: z.string().url().optional(),
        /** 可选自建步行路网地址。 */
        osrmFootUrl: z.string().url().optional(),
      })
      .strict()
      .default({ osmFallback: true, osmDemoRouting: false }),
    monitor: z
      .object({
        /** 站点拓扑由独立部署的 Python 渲染器负责语义校验。 */
        site: z.record(z.string(), z.unknown()).optional(),
        /** 生成的私有监控清单路径；未配置时沿用门店数据目录。 */
        privateConfigPath: z.string().trim().min(1).optional(),
        /** 内部门户与媒介网关的网络边界。 */
        gateway: z
          .object({
            /** WHEP 协商地址。 */
            host: z.string().trim().min(1).default("127.0.0.1"),
            /** WHEP/WebRTC 信令端口。 */
            signalingPort: z.coerce.number().int().min(1024).max(65535).default(18889),
            /** 仅限本机的分析 RTSP 端口。 */
            rtspPort: z.coerce.number().int().min(1024).max(65535).default(18554),
            /** WebRTC ICE 媒体 UDP/TCP 端口。 */
            mediaPort: z.coerce.number().int().min(1024).max(65535).default(18189),
            /** 现场单机部署时把 ICE 媒体限制到回环地址。 */
            webrtcLoopback: z.boolean().default(false),
          })
          .strict()
          .default({
            host: "127.0.0.1",
            signalingPort: 18889,
            rtspPort: 18554,
            mediaPort: 18189,
            webrtcLoopback: false,
          }),
        /** 分析进程本机观测接口。 */
        vision: z
          .object({
            /** 分析快照 HTTP 端口。 */
            snapshotPort: z.coerce.number().int().min(1024).max(65535).default(18555),
          })
          .strict()
          .default({ snapshotPort: 18555 }),
      })
      .strict()
      .default({
        privateConfigPath: undefined,
        gateway: {
          host: "127.0.0.1",
          signalingPort: 18889,
          rtspPort: 18554,
          mediaPort: 18189,
          webrtcLoopback: false,
        },
        vision: { snapshotPort: 18555 },
      }),
    security: z
      .object({
        /** 原部署的首次绑定范围，已有账号以数据库为准。 */
        demoMerchantOwner: z.string().min(1).optional(),
        demoContentOwner: z.string().min(1).optional(),
        /** 顾客匿名会话有效期，限制在一周内。 */
        anonymousSessionTtlHours: z.coerce.number().int().min(1).max(168).default(24),
        /** 顾客主页和分享链接使用的公开站点地址。 */
        customerPublicOrigin: z.string().trim().optional(),
      })
      .strict()
      .default({ anonymousSessionTtlHours: 24 }),
  })
  .strict();

type PlazaConfigFile = z.infer<typeof plazaConfigFileSchema>;

let cachedFile: { path: string; mtimeMs: number; size: number; value: PlazaConfigFile } | undefined;

/** 读取环境变量；空字符串视为未配置，避免容器模板制造无效覆盖。 */
function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** 读取非敏感 YAML 配置；仅按文件和修改时间缓存，测试改变环境变量时仍会重新装配。 */
export function readConfigFile(): PlazaConfigFile {
  const configured = env("PLAZA_CONFIG_FILE");
  if (!configured) return plazaConfigFileSchema.parse({});
  const path = resolve(configured);
  const stat = statSync(path);
  if (cachedFile?.path === path && cachedFile.mtimeMs === stat.mtimeMs && cachedFile.size === stat.size) {
    return cachedFile.value;
  }
  const parsed = plazaConfigFileSchema.parse(parseYaml(readFileSync(path, "utf8")) ?? {});
  cachedFile = { path, mtimeMs: stat.mtimeMs, size: stat.size, value: parsed };
  return parsed;
}

/** 解析可选端口变量，非法值直接报配置错误，保持默认值只在真实未配置时生效。 */
function envPort(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  return z.coerce.number().int().min(1).max(65535).parse(raw);
}

/** 解析可选毫秒变量，用于不同模型的单次调用上限。 */
function envInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  return z.coerce.number().int().min(min).max(max).parse(raw);
}

/** 解析布尔变量；仅显式 1/true 或 0/false 才改变文件配置。 */
function envBoolean(name: string, fallback: boolean): boolean {
  const raw = env(name)?.toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes"].includes(raw)) return true;
  if (["0", "false", "no"].includes(raw)) return false;
  throw new Error(name + " 必须为布尔值");
}

/** 把相对路径解析为运行进程可使用的绝对路径，容器内仍由固定挂载点决定真实位置。 */
function absolutePath(value: string | undefined, fallback: string): string {
  return resolve(value || fallback);
}

/** 构建并校验当前请求轮次的服务端配置；密钥只从挂载环境读取，不进入 YAML。 */
export function getServerRuntimeConfig() {
  const file = readConfigFile();
  const alibabaApiKey = env("ALIBABA_API_KEY") ?? null;
  const a1Base = env("A1_LLM_BASE_URL") ?? file.ai.a1.baseUrl ?? "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const a1Model = env("A1_LLM_MODEL") ?? file.ai.a1.model ?? "qwen-plus";
  const a1TimeoutMs = envInteger("A1_LLM_TIMEOUT_MS", file.ai.a1.timeoutMs ?? 7500, 1000, 7500);
  const a2Base = env("A2_EDIT_BASE_URL") ?? file.ai.a2Edit.baseUrl ?? env("A1_LLM_BASE_URL") ?? file.ai.a1.baseUrl ?? a1Base;
  const a2Model = env("A2_EDIT_MODEL") ?? file.ai.a2Edit.model ?? env("A1_LLM_MODEL") ?? file.ai.a1.model ?? a1Model;
  const b1Model = env("B1_LLM_MODEL") ?? file.ai.b1.model ?? env("A1_LLM_MODEL") ?? file.ai.a1.model ?? a1Model;
  const b1VisionBase = env("B1_VISION_BASE_URL") ?? file.ai.b1Vision.baseUrl ?? env("A1_LLM_BASE_URL") ?? file.ai.a1.baseUrl ?? a1Base;
  const b1VisionModel = env("B1_VISION_MODEL") ?? file.ai.b1Vision.model ?? "qwen3-vl-plus";
  const b2Base = env("B2_LLM_BASE_URL") ?? file.ai.b2.baseUrl ?? env("A1_LLM_BASE_URL") ?? file.ai.a1.baseUrl ?? a1Base;
  const b2Model = env("B2_LLM_MODEL") ?? file.ai.b2.model ?? env("A1_LLM_MODEL") ?? file.ai.a1.model ?? a1Model;
  const shopDataDir = absolutePath(env("SHOP_DATA_DIR") ?? file.storage.shopDataDir, ".shop-data");
  const monitorConfigPath = absolutePath(
    env("PLAZA_MONITOR_CONFIG") ?? file.monitor.privateConfigPath,
    join(shopDataDir, "monitor/config.json"),
  );
  const gatewayHost = env("MONITOR_GATEWAY_HOST") ?? file.monitor.gateway.host;
  return {
    storage: {
      shopDataDir,
      a2DataDir: absolutePath(env("A2_DATA_DIR") ?? file.storage.a2DataDir, ".a2-data"),
      a2CutoutRuntime: absolutePath(env("A2_CUTOUT_RUNTIME") ?? file.storage.a2CutoutRuntime, join(homedir(), ".local/share/a2-cutout")),
      a2OccHome: absolutePath(env("A2_OCC_HOME") ?? file.storage.a2OccHome, join(homedir(), "openchatcut-a2")),
      lianjingEnvFile: absolutePath(
        env("A2_LIANJING_ENV_FILE") ?? file.storage.lianjingEnvFile,
        join(homedir(), ".config/nfc-agent-plaza/lianjing.env"),
      ),
      b1VisionPython: absolutePath(env("B1_VISION_PYTHON"), join(homedir(), ".local/share/nfc-b1-vision/venv/bin/python")),
      b1MapPython: env("B1_MAP_PYTHON") ?? "python3",
      b1ReportChromium: env("B1_REPORT_CHROMIUM") ?? "/usr/bin/chromium",
      a2OccChromium: env("A2_OCC_CHROMIUM") ?? "/usr/bin/chromium",
    },
    ai: {
      alibabaApiKey,
      a1: { apiKey: alibabaApiKey, baseUrl: a1Base, model: a1Model, timeoutMs: a1TimeoutMs },
      a2Edit: { baseUrl: a2Base, model: a2Model },
      a2Generation: file.ai.a2Generation && {
        ...file.ai.a2Generation,
        ...aliases,
        baseUrl: "http://127.0.0.1:38180/api/v1",
        visionBaseUrl: file.ai.a2Generation.visionBaseUrl ?? a1Base,
      },
      b1: { model: b1Model },
      b1Vision: {
        baseUrl: b1VisionBase,
        model: b1VisionModel,
        apiKey: env("B1_VISION_API_KEY") ?? (b1VisionBase === a1Base ? alibabaApiKey : null),
      },
      b2: {
        apiKey: env("B2_LLM_API_KEY") ?? alibabaApiKey,
        baseUrl: b2Base,
        model: b2Model,
        timeoutMs: envInteger("B2_LLM_TIMEOUT_MS", file.ai.b2.timeoutMs ?? 45000, 1000, 60000),
        maxSteps: envInteger("B2_LLM_MAX_STEPS", file.ai.b2.maxSteps ?? 4, 2, 6),
      },
    },
    b1: {
      /** Web 和 B1 执行进程独享的服务身份，只取自密钥环境。 */
      workerToken: workerToken() ?? null,
      hostUrl: (env("B1_HOST_URL") ?? file.b1.hostUrl ?? "http://127.0.0.1:8766").replace(/\/+$/, ""),
      token: env("QWENPAW_DATA_API_TOKEN") ?? null,
      hostShopId: env("B1_HOST_SHOP_ID") ?? file.b1.hostShopId ?? null,
      hostDatasourceId: env("B1_HOST_DATASOURCE_ID") ?? file.b1.hostDatasourceId ?? null,
      hostDataFile: env("B1_HOST_DATA_FILE") ?? file.b1.hostDataFile ?? null,
      hostSnapshotSocket: env("B1_HOST_SNAPSHOT_SOCKET") ?? file.b1.hostSnapshotSocket ?? null,
      hostBindings: env("B1_HOST_BINDINGS") ?? (file.b1.hostBindings ? JSON.stringify(file.b1.hostBindings) : ""),
      remeShopId: env("B1_REME_SHOP_ID") ?? file.b1.remeShopId ?? env("B1_HOST_SHOP_ID") ?? file.b1.hostShopId ?? null,
      remePort: envPort("B1_REME_PORT", file.b1.remePort ?? 2379),
    },
    maps: {
      amapKey: env("B1_AMAP_WEB_KEY") ?? env("AMAP_WEB_SERVICE_KEY") ?? env("AMAP_MAPS_API_KEY") ?? "",
      tencentKey: env("B1_TENCENT_MAP_KEY") ?? env("TENCENT_MAP_KEY") ?? "",
      baiduBrowserAk: env("B1_BAIDU_MAP_AK") ?? null,
      osmFallback: envBoolean("B1_OSM_FALLBACK", file.maps.osmFallback),
      osmDemoRouting: envBoolean("B1_OSM_DEMO_ROUTING", file.maps.osmDemoRouting),
      photonUrl: env("B1_PHOTON_URL") ?? file.maps.photonUrl ?? "",
      osrmFootUrl: env("B1_OSRM_FOOT_URL") ?? file.maps.osrmFootUrl ?? "",
    },
    monitor: {
      privateConfigPath: monitorConfigPath,
      siteShopId: typeof file.monitor.site?.shopId === "string" ? file.monitor.site.shopId : undefined,
      gatewayHost,
      gatewaySignalingPort: envPort("MONITOR_GATEWAY_SIGNALING_PORT", file.monitor.gateway.signalingPort),
      gatewayRtspPort: envPort("MONITOR_GATEWAY_RTSP_PORT", file.monitor.gateway.rtspPort),
      gatewayMediaPort: envPort("MONITOR_GATEWAY_MEDIA_PORT", file.monitor.gateway.mediaPort),
      webrtcLoopback: envBoolean("MONITOR_WEBRTC_LOOPBACK", file.monitor.gateway.webrtcLoopback),
      visionSnapshotPort: envPort("MONITOR_VISION_SNAPSHOT_PORT", file.monitor.vision.snapshotPort),
    },
    identity: {
      demoMerchantOwner: env("DEMO_MERCHANT_OWNER") ?? file.security.demoMerchantOwner ?? null,
      demoContentOwner: env("DEMO_CONTENT_OWNER") ?? file.security.demoContentOwner ?? null,
      anonymousSessionTtlHours: envInteger(
        "ANONYMOUS_SESSION_TTL_HOURS",
        file.security.anonymousSessionTtlHours,
        1,
        168,
      ),
      customerPublicOrigin: env("CUSTOMER_PUBLIC_ORIGIN") ?? file.security.customerPublicOrigin ?? "",
    },
  } as const;
}

/** 现场视觉进程只继承必需的代理和证书设置，沿用统一视觉配置，不传入其他服务凭据。 */
export function getB1VisionProcessConfig(): { python: string; env: NodeJS.ProcessEnv } | null {
  const { storage, ai } = getServerRuntimeConfig();
  const { apiKey, baseUrl, model } = ai.b1Vision;
  if (!apiKey) return null;
  const child: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV, LANG: "C.UTF-8", PATH: process.env.PATH,
    B1_VISION_API_KEY: apiKey, B1_VISION_BASE_URL: baseUrl, B1_VISION_MODEL: model, QWEN_MM_CHAT_TIMEOUT: "30",
  };
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy",
    "all_proxy", "no_proxy", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"]) {
    const value = env(name);
    if (value) child[name] = value;
  }
  return { python: storage.b1VisionPython, env: child };
}

/** 读取连镜生成服务的密钥文件与环境覆盖；缺文件或字段不全时返回 null，由业务入口给出用户提示。 */
export function getA2LianjingConfig() {
  const runtime = getServerRuntimeConfig();
  const managed = runtime.ai.a2Generation;
  if (managed) {
    const username = env("A2_LIANJING_USERNAME");
    const password = env("A2_LIANJING_PASSWORD");
    return username && password ? {
      base: managed.baseUrl, username, password, video: managed.videoAlias, vision: managed.textAlias,
    } : null;
  }
  // 独立部署的旧连镜仍使用原用户文件。纳入统一编排后不再读取该路径。
  const file = runtime.storage.lianjingEnvFile;
  let stored: Record<string, string | undefined> = {};
  try {
    stored = parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const value = (name: string) => env(name) || stored[name]?.trim() || "";
  const parsed = z
    .object({
      base: z.string().url().transform((url) => url.replace(/\/+$/, "")),
      username: z.string().trim().min(1),
      password: z.string().min(1),
      video: z.string().trim().min(1),
      vision: z.string().trim().min(1),
    })
    .safeParse({
      base: value("A2_LIANJING_BASE_URL"),
      username: value("A2_LIANJING_USERNAME"),
      password: value("A2_LIANJING_PASSWORD"),
      video: value("A2_LIANJING_VIDEO_MODEL") || aliases.videoAlias,
      vision: value("A2_LIANJING_TEXT_MODEL") || aliases.textAlias,
    });
  return parsed.success ? parsed.data : null;
}

/** 供测试在修改同一路径的配置文件内容后清除内存缓存。 */
export function resetRuntimeConfigCache(): void {
  cachedFile = undefined;
}

/** 所有 B1 执行进程共享的并发上限，单进程槽位也受此约束。 */
export const b1MaxConcurrency = 4;

/** 校验执行服务身份，未安装执行进程时保留其他业务的读取能力。 */
function workerToken(): string | undefined {
  return z.string().regex(/^[A-Za-z0-9_.~+/=-]{32,256}$/).optional().parse(env("B1_WORKER_TOKEN"));
}

/** 内部服务与模型地址不允许携带认证参数，明文 HTTP 仅用于本机受控回环。 */
function executionUrl(name: string): URL {
  const url = new URL(z.url().parse(env(name)));
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error(name + " 需要 HTTPS 或本地回环地址");
  }
  return url;
}

/** 独立的 B1 执行入口配置。执行进程无需加载 Web 的业务库、旧 Host 或其他 AI 密钥。 */
export function getB1WorkerConfig(): {
  origin: string; token: string; binary: string; concurrency: number; model: string; baseUrl: string; apiKey: string;
} {
  const web = executionUrl("B1_EXECUTION_URL");
  if (web.pathname !== "/") throw new Error("B1_EXECUTION_URL 应为工作台内部源站");
  return {
    origin: web.origin, token: z.string().parse(workerToken()),
    binary: z.string().refine(isAbsolute).parse(env("B1_CODEX_BINARY")),
    concurrency: envInteger("B1_WORKER_CONCURRENCY", 2, 1, b1MaxConcurrency),
    model: z.string().min(1).max(128).parse(env("B1_RESPONSES_MODEL")),
    baseUrl: executionUrl("B1_RESPONSES_URL").href.replace(/\/+$/, ""),
    apiKey: z.string().min(1).parse(env("B1_RESPONSES_API_KEY")),
  };
}
