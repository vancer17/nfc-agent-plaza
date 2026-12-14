/**
 * Agent 广场应用根布局。
 *
 * 统一设置中文页面语言、移动端视口和全局视觉基线，不承载 A1 业务状态。
 */
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

/** 应用默认元数据。 */
export const metadata: Metadata = {
  title: "AI 超市 · 商家 Agent 广场",
  description: "以 NFC 触碰为数据锚点的商家经营 Agent 超市。",
};

/** 移动端优先的视口配置。 */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#f6f8fc",
};

/** 所有页面共享的 HTML 与字体渲染外壳。 */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-dvh antialiased">{children}</body>
    </html>
  );
}
