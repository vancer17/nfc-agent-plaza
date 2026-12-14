import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { GenerationForm, type GenerationInput } from "./generation-form";

vi.mock("./creative-templates-client", () => ({
  loadCreativeTemplates: async () => [
    { id: "free", name: "自由创作", style: "自由发挥", brief: "  ", shopName: true },
  ],
}));

async function mount(retryJob?: { intent: string; referenceCount: number }) {
  const onStart = vi.fn<(input: GenerationInput) => void>();
  await act(async () => {
    render(<GenerationForm merchantId="store" merchantName="测试店" busy={false}
      photos={[{ id: "window", name: "门店窗边", url: "/window.webp", role: "environment" }]}
      logos={[{ id: "logo", name: "品牌", url: "/logo.webp" }]}
      assets={[{ id: "bowl", name: "我的面", kind: "image", url: "/bowl.webp", width: 100, height: 100, durationFrames: null }]}
      retryJob={retryJob} onStart={onStart} onUpload={vi.fn()}/>);
  });
  return onStart;
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

it.each(["生活随拍", "美食特写", "门店推广"])("只选「%s」可直接出片，失败后重试不会变成 AI 自由发挥", async direction => {
  const intent = "创作风格：" + direction;
  const input = { intent, customerAssetIds: [], merchantPhotoIds: [], overlay: { shopName: false } };
  const first = await mount();
  click(direction);
  click("直接生成短片");
  expect(first).toHaveBeenCalledExactlyOnceWith({ ...input, mode: "auto" });
  cleanup();
  const retry = await mount({ intent, referenceCount: 0 });
  expect(screen.getByRole("button", {name:direction})).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByLabelText(/拍摄想法/)).toHaveValue("");
  click("先看分镜");
  expect(retry).toHaveBeenCalledExactlyOnceWith({ ...input, mode: "review" });
});

it("自由发挥母版的空白想法和片尾标识不会充当创意或参考照片", async () => {
  const onStart = await mount();
  fireEvent.click(screen.getByText("我的创作母版"));
  fireEvent.change(screen.getByLabelText("套用创作母版"), {target:{value:"free"}});
  fireEvent.click(screen.getByText("片尾设置"));
  fireEvent.change(screen.getByLabelText("片尾门店标识"), {target:{value:"logo"}});
  expect(onStart).not.toHaveBeenCalled();
  click("先看分镜");
  expect(onStart).toHaveBeenCalledWith({
    intent:"", autoCreative:true, mode:"review", customerAssetIds:[], merchantPhotoIds:[],
    overlay:{shopName:true, logoPhotoId:"logo"},
  });
});

it("只有照片时保持参考图生成，清空后不提交残留的素材用途", async () => {
  const onStart = await mount();
  // jsdom 尚未实现原生对话框的 showModal 和 close。
  const picker = screen.getByRole("dialog", {hidden:true}) as HTMLDialogElement;
  picker.showModal = () => { picker.open = true; };
  picker.close = () => { picker.open = false; };
  click("选择或上传照片");
  click("我的面");
  click("完成选择");
  fireEvent.change(screen.getByLabelText("我的面的参考用途"), {target:{value:"environment"}});
  click("直接生成短片");
  expect(onStart.mock.calls[0][0]).toMatchObject({intent:"", customerAssetIds:["bowl"], customerRoles:{bowl:"environment"}});
  expect(onStart.mock.calls[0][0]).not.toHaveProperty("autoCreative");
  click("清空照片");
  click("直接生成短片");
  expect(onStart.mock.calls[1][0]).toMatchObject({autoCreative:true, customerAssetIds:[], merchantPhotoIds:[]});
  expect(onStart.mock.calls[1][0]).not.toHaveProperty("customerRoles");
});

it("重新调整失败的任务会还原方向与多行想法，避免重复拼接方向或隐式选图", async () => {
  const intent = "创作风格：生活随拍\n沿窗拍摄\n保留环境声";
  const onStart = await mount({intent, referenceCount:1});
  expect(screen.getByRole("button", {name:"生活随拍"})).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByLabelText(/拍摄想法/)).toHaveValue("沿窗拍摄\n保留环境声");
  click("直接生成短片");
  expect(onStart).toHaveBeenCalledWith({intent, mode:"auto", customerAssetIds:[], merchantPhotoIds:[], overlay:{shopName:false}});
});
