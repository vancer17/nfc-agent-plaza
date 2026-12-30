// @vitest-environment node
/**
 * 工厂模型接入的离线边界验证。实际编码、压缩和读取虚构单据，
 * 只执行工具参数校验与本地投递准备，不连接供应商或业务服务。
 */
import ExcelJS from "exceljs";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { factoryAgentConfig } from "../../config/factory-agent";
import { templates } from "../../domain/app-factory/model";
import { planFactory } from "./agent";
import { factoryMaterial } from "./agent-material";
import { proposalTools } from "./agent-proposal";

it("在现有结构上追加选填列并保持内部边界，不允许下发发布指令",
  /** 无效工具调用允许重试，首个有效结果锁定，原始配置保持不变。 */
  async (): Promise<void> => {
    const before = structuredClone(templates.laundry);
    const stream = proposalTools(before);
    const locker = { key: "locker", label: "柜号", type: "text", internal: true };
    for (const invalid of [
      { add: [{ ...locker, required: true }] }, { add: [{ ...locker, type: "status" }] },
      { add: [{ ...locker, key: "code" }] }, { add: [locker, locker] }, { add: [locker], publish: true },
      { omit: ["note"] }, { rename: [{ key: "code", label: "顾客称呼" }] },
      { statuses: ["待确认", "已完成"] }, { restrict: ["customer"] }, { kind: "pet" }, {},
    ]) {
      expect((await stream.call("invalid", "propose_draft", invalid)).success).toBe(false);
      expect(stream.result().spec).toBeUndefined();
    }
    const change = { add: [locker], rename: [{ key: "code", label: "收衣号" }], restrict: ["amount"] };
    expect((await stream.call("apply", "propose_draft", change)).success).toBe(true);
    expect((await stream.call("again", "propose_draft", { title: "重命名" })).success).toBe(false);
    expect(stream.result().spec?.fields.at(-1)).toEqual({ ...locker, required: false });
    expect(stream.result().spec?.fields).toContainEqual(expect.objectContaining({ key: "amount", internal: true }));
    expect(stream.result().spec?.fields[0].label).toBe("收衣号");
    expect(before).toEqual(templates.laundry);
  },
);

it("新草稿接受单据差异和互斥状态，澄清问题不会创建草稿",
  /** 首次裁剪不影响模板，嵌套参数定义使用原生工具可以消费的内联形式。 */
  async (): Promise<void> => {
    const stream = proposalTools();
    expect(JSON.stringify(stream.tools)).not.toContain('"$ref"');
    expect((await stream.call("1", "propose_draft", { kind: "laundry", omit: ["status"] })).success).toBe(false);
    const states = ["接单", "交付"];
    expect((await stream.call("2", "propose_draft", { kind: "laundry", omit: ["note"], statuses: states })).success).toBe(true);
    expect(stream.result().spec?.fields).toHaveLength(templates.laundry.fields.length - 1);
    expect(stream.result().spec?.statuses).toEqual(states);
    const clarify = proposalTools();
    await clarify.call("3", "clarify", { question: "请说明登记的业务。" });
    expect(clarify.result()).toEqual({ question: "请说明登记的业务。" });
  },
);

it("表格只投递列名、类型和明确的枚举，不导出样例内容、文件名或公式",
  /** 使用真实 XLSX 写入器和已知数据验证提取边界。 */
  async (): Promise<void> => {
    const book = new ExcelJS.Workbook(), sheet = book.addWorksheet("客户档案");
    sheet.addRow(["寄养单号", "入住日期", "费用", "当前状态"]);
    sheet.addRow(["真实单号不应出现", "2027-01-01", 275, "未导入"]);
    sheet.getCell("D2").dataValidation = { type: "list", formulae: ['"待入住,已入住,已离店"'] };
    /** 每次从工作簿状态重新编码，确保测试使用实际压缩内容。 */
    async function read(): Promise<Awaited<ReturnType<typeof factoryMaterial>>> {
      const file = new File([new Uint8Array(await book.xlsx.writeBuffer())], "用户归档.xlsx");
      return factoryMaterial(file, new AbortController().signal);
    }
    expect(await read()).toEqual({ columns: [
      { label: "寄养单号", hint: "文本" }, { label: "入住日期", hint: "日期" }, { label: "费用", hint: "数字" },
      { label: "当前状态", hint: "文本", options: ["待入住", "已入住", "已离店"] },
    ] });
    sheet.getCell("C2").value = { formula: "1+1", result: 2 };
    await expect(read()).rejects.toThrow(/公式/);
    book.addWorksheet("未授权表");
    await expect(read()).rejects.toThrow(/单独/);
  },
);

it("缩小验证后的照片，剥离元数据并拒绝伪装的文件与超大附件",
  /** 检查编码实际结果，保证不会将异常输入回退为文字生成。 */
  async (): Promise<void> => {
    const source = await sharp({ create: { width: 2100, height: 420, channels: 3, background: "#cef" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const signal = new AbortController().signal;
    const data = await factoryMaterial(new File([new Uint8Array(source)], "收衣单.jpeg"), signal);
    const meta = await sharp(Buffer.from(data.images![0].split(",")[1], "base64")).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.height).toBe(1800);
    expect(meta.exif).toBeUndefined();
    await expect(factoryMaterial(new File(["<svg/>"], "伪造.png"), signal)).rejects.toMatchObject({ status: 415 });
    await expect(factoryMaterial(new File(["损坏"], "损坏.xlsx"), signal)).rejects.toMatchObject({ status: 422 });
    await expect(factoryMaterial(new File([new Uint8Array(8_388_609)], "大文件.jpg"), signal)).rejects.toMatchObject({ status: 413 });
  },
);

it("已取消和缺失独立配置的需求不允许发起模型调用",
  /** 不依赖测试机上任何真实模型配置，不允许从其他应用推断凭据。 */
  async (): Promise<void> => {
    try {
      vi.stubEnv("FACTORY_RESPONSES_API_KEY", "");
      vi.stubEnv("B1_RESPONSES_API_KEY", "unrelated");
      const request = { prompt: "登记衣物", signal: new AbortController().signal };
      await expect(planFactory(request)).rejects.toMatchObject({ status: 503 });
      await expect(planFactory({ ...request, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
      vi.stubEnv("FACTORY_CODEX_BINARY", "/bin/codex");
      vi.stubEnv("FACTORY_RESPONSES_API_KEY", "sample-only");
      vi.stubEnv("FACTORY_RESPONSES_MODEL", "demo");
      vi.stubEnv("FACTORY_RESPONSES_URL", "http://example.org/v1");
      expect(factoryAgentConfig()).toBeNull();
      vi.stubEnv("FACTORY_RESPONSES_URL", "https://example.org/v1/");
      expect(factoryAgentConfig()?.baseUrl).toBe("https://example.org/v1");
      await expect(planFactory({ ...request, prompt: "请".repeat(1001) })).rejects.toMatchObject({ status: 422 });
      const invalid = { ...request, file: new File(["损坏"], "单据.png") };
      const batch = await Promise.allSettled([planFactory(invalid), planFactory(invalid), planFactory(invalid)]);
      expect(batch).toMatchObject([
        { status: "rejected", reason: { status: 415 } },
        { status: "rejected", reason: { status: 415 } },
        { status: "rejected", reason: { status: 429 } },
      ]);
      await expect(planFactory(invalid)).rejects.toMatchObject({ status: 415 });
    } finally { vi.unstubAllEnvs(); }
  },
);
