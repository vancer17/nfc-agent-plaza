/**
 * 单元测试共享初始化。
 *
 * 加载 jest-dom 断言并清理跨测试的浏览器存储状态。
 */
import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

afterEach(
  /** 清理 React 渲染树，避免测试间 DOM 污染。 */
  () => {
    cleanup();
    if (typeof window !== "undefined") {
      window.localStorage.clear();
      window.sessionStorage.clear();
    }
  },
);
