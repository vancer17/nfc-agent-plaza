/**
 * ESLint 配置入口。
 *
 * 使用 Next.js Core Web Vitals 与 TypeScript 规则，并忽略构建产物。
 */
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    // 监控分析使用独立的 Python 环境，跳过其中的第三方脚本。
    ".venv/**",
    "out/**",
    "build/**",
    "playwright-report/**",
    "test-results/**",
    "coverage/**",
    "third-party/qrcode/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
