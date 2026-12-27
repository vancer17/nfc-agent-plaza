/** 门店视频接入的浏览器与服务端契约。设备凭据只在连接请求中提交，清单和候选不含上游取流地址。 */

/** 标准设备的只读接入方式，已有私有协议设备继续由原边缘服务管理。 */
export type MonitorDeviceKind = "onvif" | "rtsp";

/** 经授权向指定读者开放的本机虚拟通道，地址均指向门店边缘设备。 */
export interface MonitorDeviceShare {
  reader: string;
  h264: string;
  h265?: string;
  onvif: string;
}

/** 已登记的物理通道。id 用于日常管理，key 对应设备内的通道，主子码流属于同一机位。 */
export interface MonitorDeviceChannel {
  id: string;
  key: string;
  label: string;
  status: "ready" | "offline" | "disabled" | "auth" | "unknown";
  width: number;
  height: number;
  fps: number;
  codec: string;
  hasSub: boolean;
  share?: MonitorDeviceShare;
}

/** 同台录像机的多个通道只需授权一次。 */
export interface MonitorDevice {
  id: string;
  name: string;
  host: string;
  kind: MonitorDeviceKind;
  channels: MonitorDeviceChannel[];
}

/** 仅包含本店可维护的标准接入，增删及共享按返回的当前版本提交。 */
export interface MonitorDeviceList {
  version: number;
  devices: MonitorDevice[];
  canShare: boolean;
}

/** 本店边缘实例发现的 ONVIF 端点，用户选定设备后才授权该端点。 */
export interface MonitorCandidate {
  host: string;
  port: number;
  path: string;
  https: boolean;
  uuid: string;
  name: string;
}

/** 单次发现的候选清单。 */
export interface MonitorDiscovery {
  candidates: MonitorCandidate[];
}

/** 授权成功后返回可选的设备通道，已登记通道不再重复创建。 */
export interface MonitorConnectionChannel {
  key: string;
  label: string;
  hasSub: boolean;
  added: boolean;
}

/** 临时连接凭证仅用于本次验证及确认，不作为持久化设备编号。 */
export interface MonitorConnection {
  ticket: string;
  name: string;
  channels: MonitorConnectionChannel[];
}

/** 即时预览仅接收边缘端提供的单张 JPEG，不允许浏览器直连摄像头。 */
export interface MonitorDevicePreview {
  image: string;
}

/** 授权指定设备或更新已登记设备的只读凭据。RTSP 用户名和密码独立提交。 */
export interface MonitorConnectRequest {
  action: "connect";
  kind: MonitorDeviceKind;
  host?: string;
  port?: number;
  path?: string;
  https?: boolean;
  uuid?: string;
  main?: string;
  sub?: string;
  username: string;
  password: string;
  deviceId?: string;
}

/** 接入服务的单次操作请求。只有正式提交才修改边缘登记，所有此类请求都携带清单版本。 */
export type MonitorDeviceRequest =
  | { action: "discover" }
  | MonitorConnectRequest
  | { action: "preview"; ticket: string; key: string }
  | { action: "add"; version: number; ticket: string; keys: string[] }
  | { action: "enable" | "disable" | "remove"; version: number; id: string }
  | { action: "share"; version: number; id: string; reader: string };
