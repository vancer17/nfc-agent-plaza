/**
 * Next.js 运行配置。
 *
 * 仅配置当前 A1 Demo 实际使用的 Turbopack 与开发工具行为。
 */
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  devIndicators: false,
  serverExternalPackages: ["@antv/ava", "read-excel-file", "@duckdb/node-api", "playwright-core", "docx", "exceljs", "@modelcontextprotocol/sdk"],
  outputFileTracingIncludes: {
    "/api/generate": ["./src/server/a1/review-writing/SKILL.md"],
    "/api/b2/tasks/*/messages": ["./src/server/b2/review-reply/**/*"],
    "/api/b1/map-tools": ["./third-party/site-selection/poi_candidates.py", "./third-party/site-selection/LICENSE", "./third-party/site-selection/NOTICE"],
    "/api/merchant/shops/*/diagnosis/chat": ["./scripts/b1-field-photo/read_photo.py", "./third-party/site-selection/poi_candidates.py", "./third-party/site-selection/LICENSE", "./third-party/site-selection/NOTICE"],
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
