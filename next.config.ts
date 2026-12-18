/**
 * Next.js 运行配置。
 *
 * 旧顾客书签在进入工作台布局前转入独立公开路由。工作台权限仍由服务端页面与 API 校验。
 */
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  devIndicators: false,
  /** 不带工作台来源的旧评价目录仍从公开门店入口读取。 */
  async rewrites() {
    return {
      beforeFiles: [{
        source: "/agents/experience-assistant",
        missing: [{ type: "query", key: "from", value: "workspace" }],
        destination: "/customer/reviews",
      }],
      afterFiles: [],
      fallback: [],
    };
  },
  /** 早期顾客剪辑链接使用工作台路径，保留点位和工程地址并转至顾客专属路由。 */
  async redirects() {
    return ["from", "origin"].map(/** 旧项目库和编辑器分别使用来源和原始来源参数。 */ key => ({
      source: "/agents/content-workspace/:path*",
      has: [
        { type: "query" as const, key, value: "a2" },
        { type: "query" as const, key: "card", value: "(?<point>[A-Za-z0-9_-]+)" },
      ],
      destination: "/t/:point/studio/:path*",
      permanent: false,
    }));
  },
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
