/** B1 随服务版本分发的只读分析方法。仅信任固定目录清单，不加载宿主插件、脚本或用户工作区。 */
import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { executionLimits } from "@/domain/b1/execution";
import { ShopError } from "@/server/shops/http";

/** 平台审核后随服务发布。目录名不能由模型、资料或环境变量扩充。 */
const installed = [
  "b1-growth-pulse", "b1-review-reputation", "b1-retention", "b1-product-mix", "b1-experiment",
] as const;

/** 只接受方法标识，不接受路径、安装源或外部依赖。 */
export const methodSchema = z.strictObject({ method: z.enum(installed) });

/** 每个包只含方法正文和用于工具发现的说明，不提供额外权限。 */
interface Guide {
  name: typeof installed[number];
  description: string;
  text: string;
}

/** 服务进程只加载一次静态方法包。缺失、标识不符、正文为空或超长的包不注册，其他工具仍可用。 */
function bundledMethods(): Guide[] {
  const guides: Guide[] = [];
  for (const name of installed) {
    try {
      const text = readFileSync(join(process.cwd(), "scripts/b1-field-tools/methods", name, "SKILL.md"), "utf8");
      const header = /^---\r?\n([\s\S]+?)\r?\n---\r?\n/u.exec(text);
      if (!header || !text.slice(header[0].length).trim() || Buffer.byteLength(text) > executionLimits.receiptBytes) continue;
      const meta = z.strictObject({ name: z.literal(name), description: z.string().trim().min(1).max(240) })
        .parse(parse(header[1]));
      guides.push({ ...meta, text });
    } catch {
      console.warn("[B1] 预装分析方法不可用", name);
    }
  }
  return guides;
}

/** 预装包独立于对话，在注册和实际调用时重新按当前部署策略筛选。 */
const guides = bundledMethods();

/** 让模型只见到实际可调用的方法名称和范围，阅读正文沿用原 MCP 工具。 */
export function activeMethods(): Guide[] {
  const { disabledMethods } = getServerRuntimeConfig().b1;
  return guides.filter(
    /** 停用清单只用于收回现有能力。 */
    (guide: Guide): boolean => !disabledMethods.has(guide.name) && !disabledMethods.has("*"),
  );
}

/** 不信任已恢复线程中的旧工具说明。缓存命中也先复核清单。 */
export function readMethod(input: z.infer<typeof methodSchema>): string {
  for (const guide of activeMethods()) if (guide.name === input.method) return guide.text;
  throw new ShopError(403, "该分析方法暂不可用，可继续使用已授权的数据和基础工具。");
}
