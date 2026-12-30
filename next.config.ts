/**
 * Next.js 运行配置。
 *
 * 集中声明服务端外部依赖、工具资源追踪和 Turbopack 行为。
 */
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  devIndicators: false,
  serverExternalPackages: ["ws", "@antv/ava", "read-excel-file", "@duckdb/node-api", "playwright-core", "docx", "exceljs", "@modelcontextprotocol/sdk"],
  outputFileTracingIncludes: {
    "/api/generate": ["./src/server/a1/review-writing/*.md"],
    "/api/b2/tasks/*/messages": ["./src/server/b2/review-reply/**/*"],
    "/api/b1/store-tools": [
      "./third-party/site-selection/poi_candidates.py", "./third-party/site-selection/LICENSE",
      "./third-party/site-selection/NOTICE", "./scripts/b1-field-tools/methods/*/SKILL.md",
      "./scripts/b1-worker/export-snapshot.mjs", "./scripts/b1-worker/extract-document.mts",
    ],
  },
  experimental: {
    agentUpgrade: false,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
