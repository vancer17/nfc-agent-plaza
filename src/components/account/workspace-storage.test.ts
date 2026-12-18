/** 工作台账号切换不复用原员工草稿，顾客入口不受影响。 */
import { expect, it } from "vitest";
import { activateWorkspace, clearWorkspaceStorage } from "./workspace-storage";

it("工作台会话结束时清除本标签页经营缓存，保留顾客进度和分屏偏好", /** 注销只清理经营缓存。 */ (): void => {
  const personal = ["b1:chat:v1:store", "b2:unsaved-draft:task", "shop-edit:v1:scope", "a2:cutout:merchant:record"];
  const guest = ["store-visit:example", "a2:cutout:customer:record"];
  for (const key of [...personal, ...guest]) sessionStorage.setItem(key, "draft");
  localStorage.setItem("monitor.layout.store", "4");
  clearWorkspaceStorage();
  for (const key of personal) expect(sessionStorage.getItem(key)).toBeNull();
  for (const key of guest) expect(sessionStorage.getItem(key)).toBe("draft");
  expect(localStorage.getItem("monitor.layout.store")).toBe("4");
});

it("离开工作台时错过换号通知，也能在再次进入时识别终端变化",
  /** 同终端内保留草稿，换终端时清理并触发一次整页刷新。 */
  (): void => {
    expect(activateWorkspace("first")).toBe(false);
    sessionStorage.setItem("b2:unsaved-draft:item", "previous");
    expect(activateWorkspace("first")).toBe(false);
    expect(sessionStorage.getItem("b2:unsaved-draft:item")).toBe("previous");
    expect(activateWorkspace("second")).toBe(true);
    expect(sessionStorage.getItem("b2:unsaved-draft:item")).toBeNull();
    expect(activateWorkspace("second")).toBe(false);
    clearWorkspaceStorage();
    expect(activateWorkspace("third")).toBe(false);
  },
);
