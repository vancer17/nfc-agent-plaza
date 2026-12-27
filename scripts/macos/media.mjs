/** macOS 演示站点在启动时装配出片及经营数据依赖。仅允许本站点配置的外部账号。 */
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { hostBindingsSchema } from "../../src/config/runtime.ts";

const field = z.string().trim().max(4096).regex(/^[^\0\r\n]*$/u).default("");
const python = field.refine(/** 指向可选的本机解释器，拒绝拼接命令。 */ path => !path || isAbsolute(path));
const generation = z.strictObject({
  baseUrl: field, username: field, password: field, visionModel: field, videoModel: field,
});
const diagnosis = z.strictObject({
  hostUrl: field, token: field, bindings: hostBindingsSchema.default({ shops: {}, groups: {} }),
  visionPython: python, mapPython: python,
});
const settings = z.strictObject({ lianjing: generation.prefault({}), b1: diagnosis.prefault({}) });

/** 空配置不连接开发机或开发账号。启动器仅在初装时将此结构写入用户设置。 */
export const mediaDefaults = settings.parse({});

/** 以本机回环或指定的 HTTPS 站点为服务边界，禁止将口令和令牌发送到明文远端。
 * @param {string} input 站点 API 根地址
 * @returns {string} 可追加 API 路径的根地址
 */
function endpoint(input) {
  const error = new Error("连镜与经营诊断只支持 HTTPS 或本机 HTTP 地址，不含用户信息、查询参数和片段。");
  if (!URL.canParse(input)) throw error;
  const url = new URL(input);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) throw error;
  return url.href.replace(/\/+$/u, "");
}

/** 由已安装的资源根目录和用户私有设置构造子进程环境。外部服务仅在用户明确绑定后启用。
 * @param {string} resources 应用 Contents/Resources 绝对路径
 * @param {string} home 用户演示根目录
 * @param {unknown} [options] settings.json 中的 media 对象
 * @returns {Record<string, string>} 供统一运行时读取的字段
 */
export function mediaEnvironment(resources, home, options = {}) {
  const parsed = settings.safeParse(options);
  if (!parsed.success) throw new Error("请核对 settings.json 中的 media 字段和经营资料绝对路径。");
  const { lianjing, b1 } = parsed.data;
  const chromium = join(resources, "media/chromium/chrome-headless-shell");
  /** @type {Record<string, string>} */
  const env = {
    A2_OCC_HOME: join(resources, "media/openchatcut"),
    A2_OCC_CHROMIUM: chromium,
    B1_REPORT_CHROMIUM: chromium,
    // 阻止兼容路径自动复用当前用户主目录中旧工作站的连镜凭据。
    A2_LIANJING_ENV_FILE: join(home, "lianjing.env"),
  };
  if (lianjing.baseUrl || lianjing.username || lianjing.password) {
    if (!(lianjing.baseUrl && lianjing.username && lianjing.password)) throw new Error("请同时填写连镜服务地址、普通账号和密码。");
    env.A2_LIANJING_BASE_URL = endpoint(lianjing.baseUrl);
    env.A2_LIANJING_USERNAME = lianjing.username;
    env.A2_LIANJING_PASSWORD = lianjing.password;
    if (lianjing.videoModel) env.A2_LIANJING_VIDEO_MODEL = lianjing.videoModel;
    if (lianjing.visionModel) env.A2_LIANJING_TEXT_MODEL = lianjing.visionModel;
  }
  if (b1.hostUrl || b1.token) {
    if (!(b1.hostUrl && b1.token)) throw new Error("请同时填写经营资料服务地址和演示令牌。");
    env.B1_HOST_URL = endpoint(b1.hostUrl);
    env.QWENPAW_DATA_API_TOKEN = b1.token;
    env.B1_HOST_BINDINGS = JSON.stringify(b1.bindings);
  }
  if (b1.visionPython) env.B1_VISION_PYTHON = b1.visionPython;
  if (b1.mapPython) env.B1_MAP_PYTHON = b1.mapPython;
  return env;
}
