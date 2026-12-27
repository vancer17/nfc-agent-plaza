import { defaultCameraName, type MonitorTreeDevice } from "@/domain/monitor-tree";

/** 清单旧版本才按原来的顺序回退。默认名称已有编号，导航上只为自定义名称加前缀。 */
export function deviceLabel(device: MonitorTreeDevice, index: number) {
  const value = device.number ?? index + 1;
  const number = String(value).padStart(2, "0");
  const prefix = device.name === defaultCameraName(value) ? "" : number;
  return { value, prefix, label: prefix ? prefix + " " + device.name : device.name };
}
