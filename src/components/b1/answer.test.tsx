/** 经营回答只解析普通页面和经营依据链接，正文无权触发文件读取。 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Answer } from "./answer";

it("客流和经营依据保留页内跳转，商户页面和普通网页单独打开",
  /** 验证工作台侧栏锚点和外链的浏览器行为。 */
  (): void => {
    render(<Answer text={"[核对客流](#b1-traffic) · [经营依据](#b1-data) · [未知](#unknown)" +
      " · [门店管理](/merchant/stores) · [资料](https://example.org/)"} />);
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(links[0]).toHaveAttribute("href", "#b1-traffic");
    expect(links[1]).toHaveAttribute("href", "#b1-data");
    for (const link of links.slice(0, 2)) expect(link).not.toHaveAttribute("target");
    for (const link of links.slice(2)) expect(link).toHaveAttribute("rel", "noreferrer");
  },
);

it("旧文件路径、图片和内部接口只展示原文，不读取资料或生成报告入口",
  /** 使用有标题、列表和表格的正文检查标点、行内说明和原始排版。 */
  (): void => {
    const read = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", read);
    try {
      render(<Answer text={"照片原件在[门头](#artifact:uploads/src.jpg)、![前场](https://example.org/image.jpg)。\n\n" +
        "## 支撑文件\n\n- [报告](#artifact:weekly.html)、[清单](/api/merchant/files)\n\n" +
        "| 时段 | 依据 |\n|---|---|\n| 午市 | [明细](#artifact:result/table.csv) |"} />);
      expect(screen.getByText("门头").closest("p")).toHaveTextContent("照片原件在门头、前场。");
      expect(screen.getByRole("listitem")).toHaveTextContent("报告、清单");
      expect(screen.getByRole("table")).toHaveTextContent("午市明细");
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      expect(read).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
