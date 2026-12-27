/** 正式 Web 的 Node 预加载入口。显式挂载并验证专属 env，禁止执行文件中的 shell 语法。 */
import { readSecrets, requireSecret, webKeys } from "./secrets.mts";
import { getA2LianjingConfig, getServerRuntimeConfig } from "../../src/config/runtime.ts";

const values = readSecrets(process.env.PLAZA_SECRET_ENV_FILE || "/run/secrets/plaza-web.env", webKeys);
for (const name of ["ALIBABA_API_KEY", "A2_LIANJING_USERNAME", "A2_LIANJING_PASSWORD"]) requireSecret(values, name);
Object.assign(process.env, values);
if (!getServerRuntimeConfig().ai.a2Generation || !getA2LianjingConfig()) {
  throw new Error("未加载统一配置中的 ai.a2Generation 或普通服务账号");
}
