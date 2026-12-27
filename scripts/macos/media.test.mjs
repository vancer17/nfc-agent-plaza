/** macOS 演示版的独立连镜、店铺授权和私有目录。只使用合成的临时配置，不连接模型或用户服务。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mediaEnvironment, mediaDefaults } from "./media.mjs";
import { getA2LianjingConfig, getServerRuntimeConfig } from "../../src/config/runtime.ts";

const base = "/Applications/Agent Plaza.app/Contents/Resources";
const home = "/Users/example/Library/Application Support/Agent Plaza";

test("空设置仅定位本机工具，不带入原工作站的服务账号", /** 检查默认配置无外部授权。 */ () => {
  const env = mediaEnvironment(base, home, mediaDefaults);
  assert.equal(env.A2_OCC_HOME, base + "/media/openchatcut");
  assert.equal(env.A2_OCC_CHROMIUM, base + "/media/chromium/chrome-headless-shell");
  assert.equal(env.B1_REPORT_CHROMIUM, env.A2_OCC_CHROMIUM);
  assert.equal(env.A2_LIANJING_USERNAME, undefined);
  assert.equal(env.QWENPAW_DATA_API_TOKEN, undefined);
  assert.equal(env.B1_HOST_BINDINGS, undefined);
});

test("外部普通账号和诊断资料仅通过统一配置接入", /** 将启动器输出交给服务现有读取函数。 */ () => {
  const bindings = { shops: { demo: { datasourceId: "fixture", dataFile: "/tmp/example.sqlite" } } };
  const env = mediaEnvironment(base, home, {
    lianjing: { baseUrl: "https://example.org/api/v1/", username: "demo", password: "sample" },
    b1: { hostUrl: "http://127.0.0.1:8766/", token: "local", bindings },
  });
  const previous = process.env;
  try {
    process.env = env;
    const config = getServerRuntimeConfig();
    assert.equal(config.b1.hostUrl, "http://127.0.0.1:8766");
    assert.deepEqual(JSON.parse(config.b1.hostBindings), bindings);
    assert.equal(config.b1.token, "local");
    assert.equal(getA2LianjingConfig()?.base, "https://example.org/api/v1");
    assert.equal(getA2LianjingConfig()?.username, "demo");
  } finally { process.env = previous; }
});

test("拒绝明文远端、含口令的地址及未授权环境变量", /** 报错中也不包含外部账号。 */ () => {
  for (const hostUrl of ["http://example.org", "file:///etc", "https://user:bad@example.org", "https://example.org/?token=bad"]) {
    assert.throws(/** 明文站点或带凭据地址。 */ () => mediaEnvironment(base, home, {
      b1: { hostUrl, token: "private" },
    }), /^Error: 连镜与经营诊断只支持 HTTPS 或本机 HTTP 地址，不含用户信息、查询参数和片段。$/u);
  }
  assert.throws(/** 不得透传任意服务进程变量。 */ () => mediaEnvironment(base, home, {
    NODE_OPTIONS: "--version",
  }), /media/u);
  assert.throws(/** 不完整的服务账号不能进入业务。 */ () => mediaEnvironment(base, home, {
    lianjing: { username: "a" },
  }), /同时填写/u);
});
