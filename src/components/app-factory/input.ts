/** 应用工厂输入约定。两处提示框共用键盘交互和同源客户端类型。 */
import type { KeyboardEvent } from "react";
import type { factoryApi } from "@/domain/app-factory/client";

/** 页面不持有上游凭据，所有请求通过当前门店的同源客户端发起。 */
export type FactoryClient = ReturnType<typeof factoryApi>;

/** 输入法候选与换行不触发表单，回车提交一条完整需求。 */
export function submitPrompt(event: KeyboardEvent<HTMLTextAreaElement>): void {
  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }
}
